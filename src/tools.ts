import { z } from "zod";
import {
  CorpusConfig,
  DateString,
  type Document,
  grounding,
  hash,
  Name,
  publicError,
  sections,
  UserError,
  windowText,
} from "./domain";
import { corpusClient, type Env } from "./env";
import { sharedFetch } from "./fetch";
import { api, DT, parsePage } from "./sources";
import skillFiles from "./skills.json";
import {
  buildVectorFilter,
  EMBED_TIMEOUT_MS,
  EmbedTimeoutError,
  embedPassageQuery,
  embedQuery,
  MAX_TOPK,
  MAX_TOPK_FAST,
  ROUTER_NAMESPACE,
  SKIP_INDEX_KINDS,
  withTimeout,
} from "./embeddings";
import type { ChunkHit, VectorIdHit } from "./corpus";

export const SUMMARY_MODEL = "@cf/meta/llama-3.3-70b-instruct-fp8-fast";
const SUMMARY_PROMPT = `You summarise a record from an IETF working group for a researcher.
Write at most 250 words of plain prose. State what was proposed, the distinct positions and who
held them, and any chair statement or outcome that is explicitly written in the text, citing
message numbers like [3]. Do not infer consensus, support counts or decisions that the text does
not state; if the outcome is unclear, say so. Never invent names, dates or document references.`;

type Refs = Record<string, { normative?: string[]; informative?: string[] }>;
type RfcGraph = {
  at: number;
  refs: Refs;
  citedNormative: Map<string, number[]>;
  citedInformative: Map<string, number[]>;
};
let rfcGraph: RfcGraph | undefined;
function buildRfcGraph(refs: Refs): RfcGraph {
  const citedNormative = new Map<string, number[]>();
  const citedInformative = new Map<string, number[]>();
  for (const [from, entry] of Object.entries(refs)) {
    const num = Number(from);
    for (const target of entry.normative ?? []) {
      const list = citedNormative.get(target);
      if (list) list.push(num);
      else citedNormative.set(target, [num]);
    }
    for (const target of entry.informative ?? []) {
      const list = citedInformative.get(target);
      if (list) list.push(num);
      else citedInformative.set(target, [num]);
    }
  }
  for (const list of citedNormative.values()) list.sort((a, b) => a - b);
  for (const list of citedInformative.values()) list.sort((a, b) => a - b);
  return { at: Date.now(), refs, citedNormative, citedInformative };
}

const RFC_QUEUE_URL = "https://queue.rfc-editor.org/api/v1/queue/index.json";
type RawQueueItem = {
  name?: string;
  rev?: string;
  rfcNumber?: number | null;
  title?: string;
  stream?: string;
  group?: string;
  groupName?: string;
  stdLevel?: string;
  disposition?: string;
  clusters?: number[];
  pages?: number;
  enqueuedAtIso?: string;
  finalReviewStartedAtIso?: string | null;
  finalApprovalCounts?: { approved?: number; total?: number };
  assignmentsByRoles?: {
    role?: string;
    roleName?: string;
    blockingReasons?: { reason?: { name?: string } }[];
  }[];
  pendingActivities?: { slug?: string; name?: string }[];
  references?: {
    relationship?: string;
    targetDraftName?: string;
    targetRfcNumber?: number | null;
    targetDisposition?: string;
    targetIsReceived?: boolean;
    targetIsBlocked?: boolean;
  }[];
};
type QueueItem = {
  name: string;
  rev: string;
  rfcNumber: number | null;
  title: string;
  stream: string;
  group: string;
  stdLevel: string;
  disposition: string;
  assignments: string[];
  blockingReasons: string[];
  clusters: number[];
  enqueuedAt: string | null;
  finalReviewStartedAt: string | null;
  finalApprovals: { approved: number; total: number } | null;
  pendingActivities: string[];
  references: {
    target: string;
    rfcNumber: number | null;
    disposition: string | null;
    received: boolean;
    blocked: boolean;
  }[];
};
type RfcQueueCache = {
  at: number;
  timestampIso: string | null;
  items: QueueItem[];
  byDraft: Map<string, QueueItem>;
};
let rfcQueue: RfcQueueCache | undefined;
function parseRfcQueue(body: string): RfcQueueCache {
  const data = JSON.parse(body) as {
    timestampIso?: string;
    items?: RawQueueItem[];
  };
  const items: QueueItem[] = (data.items ?? [])
    .filter((r) => typeof r.name === "string" && r.name)
    .map((r) => ({
      name: r.name!,
      rev: String(r.rev ?? ""),
      rfcNumber: r.rfcNumber ?? null,
      title: String(r.title ?? ""),
      stream: String(r.stream ?? ""),
      group: String(r.group ?? ""),
      stdLevel: String(r.stdLevel ?? ""),
      disposition: String(r.disposition ?? ""),
      assignments: (r.assignmentsByRoles ?? [])
        .map((a) => a.role ?? a.roleName ?? "")
        .filter(Boolean),
      blockingReasons: (r.assignmentsByRoles ?? [])
        .flatMap((a) => a.blockingReasons ?? [])
        .map((b) => b.reason?.name ?? "")
        .filter(Boolean),
      clusters: r.clusters ?? [],
      enqueuedAt: r.enqueuedAtIso ?? null,
      finalReviewStartedAt: r.finalReviewStartedAtIso ?? null,
      finalApprovals:
        r.finalApprovalCounts && typeof r.finalApprovalCounts.total === "number"
          ? {
              approved: r.finalApprovalCounts.approved ?? 0,
              total: r.finalApprovalCounts.total,
            }
          : null,
      pendingActivities: (r.pendingActivities ?? [])
        .map((p) => p.slug ?? p.name ?? "")
        .filter(Boolean),
      references: (r.references ?? []).map((ref) => ({
        target: String(ref.targetDraftName ?? ""),
        rfcNumber: ref.targetRfcNumber ?? null,
        disposition: ref.targetDisposition ?? null,
        received: Boolean(ref.targetIsReceived),
        blocked: Boolean(ref.targetIsBlocked),
      })),
    }));
  return {
    at: Date.now(),
    timestampIso: data.timestampIso ?? null,
    items,
    byDraft: new Map(items.map((item) => [item.name, item])),
  };
}
async function loadRfcQueue(env: Env): Promise<RfcQueueCache> {
  if (!rfcQueue || Date.now() - rfcQueue.at > 900_000) {
    const res = await sharedFetch(env, RFC_QUEUE_URL, "application/json", 900);
    rfcQueue = parseRfcQueue(res.body);
  }
  return rfcQueue;
}
export function clearToolCaches() {
  rfcQueue = undefined;
  dtStatesCache = undefined;
  personNameCache.clear();
}

const filters = z.object({
  replyTo: z.string().max(1000).optional(),
  thread: z.string().max(1000).optional(),
  kind: z.string().max(50).optional(),
  file: z.string().max(200).optional(),
  since: DateString.optional(),
  until: DateString.optional(),
  author: z.string().max(200).optional(),
  contains: z.string().max(500).optional(),
  state: z.string().max(100).optional(),
  label: z.string().max(100).optional(),
  person: z
    .string()
    .max(200)
    .optional()
    .describe("A people/... record id; matches every alias it consolidates"),
  role: z
    .string()
    .min(1)
    .max(60)
    .optional()
    .describe("Filter by structural role (e.g. 'Chair', 'Area Director', 'Editor', 'Author')"),
  limit: z.number().int().min(1).max(200).default(50),
  offset: z.number().int().min(0).max(100000).default(0),
});
const corpus = z.object({ corpus: Name });
const selection = corpus.extend(filters.shape);
const text = z.string().min(1).max(1000);
const RfcNumber = z.coerce.number().int().positive().max(99999);
const slug = (uri: unknown) =>
  typeof uri === "string" ? (uri.replace(/\/+$/, "").split("/").pop() ?? uri) : null;
const read = corpus.extend({
  id: text,
  start: z.number().int().min(1).default(1),
  lines: z.number().int().min(1).max(500).default(200),
  section: z.string().max(80).optional(),
});
export type Definition = {
  description: string;
  schema: z.ZodType;
  readOnly?: boolean;
  openWorld?: boolean;
  run: (args: any) => Promise<unknown>;
};

const stripDraftRev = (draft: string) => draft.replace(/-\d{2}$/, "");
function subscribeUrlFor(subscribe: unknown, listEmail: unknown): string | null {
  const raw = typeof subscribe === "string" ? subscribe.trim() : "";
  if (/^https?:\/\//i.test(raw))
    return raw.replace(/^http:\/\/(www\.ietf\.org|mailman\d*\.ietf\.org)\//i, "https://$1/");
  if (/^[^\s@]+@[^\s@]+$/.test(raw)) return `mailto:${raw}?subject=subscribe`;
  const email = typeof listEmail === "string" ? listEmail.trim() : "";
  const ietfList = /^([a-z0-9][a-z0-9._-]+)@ietf\.org$/i.exec(email)?.[1];
  if (ietfList) return `https://www.ietf.org/mailman/listinfo/${ietfList}`;
  return null;
}
function extractBlockquotes(body: string): string[] {
  const quotes: string[] = [];
  let current: string[] = [];
  for (const line of body.split("\n")) {
    const m = /^>\s?(.*)$/.exec(line);
    if (m) {
      if (m[1].trim()) current.push(m[1].trim());
    } else if (current.length) {
      quotes.push(current.join(" "));
      current = [];
    }
  }
  if (current.length) quotes.push(current.join(" "));
  return quotes;
}
const normalizeWs = (s: string) => s.replace(/\s+/g, " ").trim();
const CommentEntry = z
  .object({
    title: z.string().min(1).max(200),
    body: z.string().min(1).max(12000),
  })
  .strict();
function localDate(iso: string, timeZone: string): string | undefined {
  const d = new Date(iso);
  if (Number.isNaN(d.valueOf())) return undefined;
  let fmt: Intl.DateTimeFormat;
  try {
    fmt = new Intl.DateTimeFormat("en-US", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    });
  } catch {
    fmt = new Intl.DateTimeFormat("en-US", {
      timeZone: "UTC",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    });
  }
  const parts = fmt.formatToParts(d);
  const get = (t: string) => parts.find((p) => p.type === t)?.value;
  return `${get("year")}-${get("month")}-${get("day")}`;
}
const GH_BLOAT_KEYS = new Set([
  "user",
  "reactions",
  "body",
  "node_id",
  "url",
  "html_url",
  "issue_url",
  "comments_url",
  "events_url",
  "labels_url",
  "repository_url",
  "timeline_url",
  "pull_request_url",
  "performed_via_github_app",
  "pull_request",
  "sub_issues_summary",
  "issue_dependencies_summary",
  "head",
  "base",
  "_links",
  "assignee",
  "assignees",
  "requested_reviewers",
  "requested_teams",
  "milestone",
  "active_lock_reason",
  "closed_by",
]);

function compactMetadata(kind: unknown, metadata: unknown): Record<string, unknown> | undefined {
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) return undefined;
  const obj = metadata as Record<string, unknown>;
  if (kind !== "issues" && kind !== "pulls") return obj;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (GH_BLOAT_KEYS.has(k) || v === null || v === undefined || v === "") continue;
    out[k] = v;
  }
  return out;
}

type DtState = { type: string; slug: string; name: string };
let dtStatesCache: { at: number; byUri: Map<string, DtState> } | undefined;
const personNameCache = new Map<string, string>();

async function resolvePersonName(env: Env, personId: string): Promise<string | undefined> {
  const id = personId.replace(/\/+$/, "").split("/").pop() ?? "";
  if (!/^\d+$/.test(id)) return undefined;
  const cached = personNameCache.get(id);
  if (cached) return cached;
  try {
    const res = await sharedFetch(
      env,
      `${DT}/api/v1/person/person/${id}/`,
      "application/json",
      86400,
    );
    const data = JSON.parse(res.body) as { name?: string; ascii?: string };
    const resolved = (data.name || data.ascii || "").trim();
    if (resolved) {
      if (personNameCache.size > 500) personNameCache.clear();
      personNameCache.set(id, resolved);
      return resolved;
    }
  } catch {
    // Best-effort Datatracker person name lookup.
  }
  return undefined;
}

async function loadDtStates(env: Env): Promise<Map<string, DtState>> {
  if (dtStatesCache && Date.now() - dtStatesCache.at < 86_400_000) return dtStatesCache.byUri;
  const res = await sharedFetch(env, api("doc/state", { limit: "500" }), "application/json", 86400);
  const page = parsePage(res.body);
  const byUri = new Map<string, DtState>();
  for (const row of page.rows as Array<{
    resource_uri?: string;
    type?: string;
    slug?: string;
    name?: string;
  }>) {
    if (!row.resource_uri || !row.name) continue;
    const typeSlug = (row.type ?? "").replace(/\/+$/, "").split("/").pop() ?? "state";
    byUri.set(row.resource_uri, { type: typeSlug, slug: row.slug ?? "", name: row.name });
  }
  if (byUri.size) dtStatesCache = { at: Date.now(), byUri };
  return byUri;
}

function normalizeDraftItem(
  row: Record<string, unknown>,
  statesMap: Map<string, DtState> | null,
  rfcNumber: number | null,
) {
  const rawStates = Array.isArray(row.states) ? row.states : [];
  const resolvedStates =
    statesMap && statesMap.size
      ? rawStates
          .map((u) => (typeof u === "string" ? statesMap.get(u) : undefined))
          .filter((s): s is DtState => Boolean(s))
      : [];
  const findState = (type: string) => resolvedStates.find((s) => s.type === type)?.name;
  const status = findState("draft-iesg") ?? findState("draft");
  const wgState = findState("draft-stream-ietf") ?? findState("draft-stream-irtf");
  const rfc =
    rfcNumber ??
    (typeof row.rfc_number === "number"
      ? row.rfc_number
      : typeof row.rfc === "number"
        ? row.rfc
        : null);
  const uriTail = (v: unknown) =>
    typeof v === "string" ? v.replace(/\/+$/, "").split("/").pop() : undefined;
  return {
    name: row.name,
    rev: row.rev,
    ...(row.title ? { title: row.title } : {}),
    ...(status ? { status } : {}),
    ...(wgState ? { wgState } : {}),
    ...(rfc ? { rfc } : {}),
    ...(resolvedStates.length
      ? { states: resolvedStates.map((s) => `${s.type}: ${s.name}`) }
      : rawStates.length
        ? { states: rawStates }
        : {}),
    ...(row.stream ? { stream: uriTail(row.stream) ?? row.stream } : {}),
    ...(row.intended_std_level
      ? { intended_std_level: uriTail(row.intended_std_level) ?? row.intended_std_level }
      : {}),
    ...(row.std_level ? { std_level: uriTail(row.std_level) ?? row.std_level } : {}),
    ...(row.group ? { group: row.group } : {}),
    ...(row.ad ? { ad: row.ad } : {}),
    ...(row.shepherd ? { shepherd: row.shepherd } : {}),
    ...(row.expires ? { expires: row.expires } : {}),
    ...(row.time ? { time: row.time } : {}),
    ...(typeof row.pages === "number" ? { pages: row.pages } : {}),
    ...(typeof row.abstract === "string" && row.abstract.trim()
      ? { abstract: row.abstract.trim() }
      : {}),
  };
}

function renderDocument(
  d: {
    id: string;
    url: string;
    version?: string;
    published?: string;
    ageDays?: number;
    stale?: boolean;
    text: string;
  } & Record<string, unknown>,
  args: { start: number; lines: number; section?: string },
) {
  const prov = {
    ...(d.version ? { version: d.version } : {}),
    ...(d.published ? { published: d.published } : {}),
    ...(d.ageDays !== undefined ? { ageDays: d.ageDays } : {}),
    ...(d.stale ? { stale: true } : {}),
  };
  if (args.section) {
    const outline = sections(d.text);
    if (args.section === "outline") return { id: d.id, url: d.url, ...prov, outline };
    const heading = outline.find(
      (h) => h.section === args.section || h.section === `Appendix ${args.section}`,
    );
    if (!heading) return { id: d.id, url: d.url, ...prov, error: "Section not found", outline };
    const subPrefix = `${heading.section.replace(/^Appendix /, "")}.`;
    const next = outline.find(
      (h) =>
        h.line > heading.line &&
        !h.section.startsWith(heading.section + ".") &&
        !h.section.startsWith(subPrefix),
    );
    return {
      id: d.id,
      url: d.url,
      ...prov,
      ...windowText(
        d.text,
        heading.line,
        Math.min(args.lines, (next?.line ?? d.text.split("\n").length + 1) - heading.line),
      ),
    };
  }
  const metadata = compactMetadata(d.kind, d.metadata);
  return {
    ...d,
    ...(metadata !== undefined ? { metadata } : {}),
    ...windowText(d.text, args.start, args.lines),
  };
}

export function definitions(env: Env, operator = false): Record<string, Definition> {
  const stub = (corpus: string) => corpusClient(env, corpus);
  const registry = stub("_registry");
  async function live(url: string) {
    const response = await sharedFetch(env, url, "application/json", 300);
    const page = parsePage(response.body);
    return {
      items: page.rows,
      next: page.next ? new URL(page.next, url).href : null,
      complete: !page.next,
      fetchedAt: new Date(response.fetchedAt).toISOString(),
      source: url,
    };
  }
  async function readDocument(args: z.infer<typeof read> & { repo?: string }) {
    const c = stub(args.corpus);
    const d = await c.get(args.id, /^https?:\/\//i.test(args.id));
    if (d) return renderDocument(d, args);
    const num = /^#?(\d+)$/.exec(args.id.trim())?.[1];
    if (num) {
      const repo = args.repo
        ?.trim()
        .replace(/^https?:\/\/(?:www\.)?github\.com\//i, "")
        .replace(/\/+$/, "");
      if (repo && !/^[\w.-]+(?:\/[\w.-]+)?$/.test(repo))
        throw new UserError("Invalid repository filter");
      if (repo) {
        const repoSlug = repo.replace("/", "-");
        const exactHits = await Promise.all([
          c.get(`issues/${repo}/${num}`),
          c.get(`issues/seed/${repoSlug}/${num}`),
          c.get(`pulls/${repo}/${num}`),
          c.get(`pulls/seed/${repoSlug}/${num}`),
        ]);
        const hit = exactHits.find(Boolean);
        if (hit) return renderDocument(hit, args);
      }
      for (const kind of ["issues", "pulls"] as const) {
        const candidates = repo
          ? [...new Set([`${kind}/*${repo}*/${num}`, `${kind}/*${repo.replace("/", "-")}*/${num}`])]
          : [`${kind}/*/${num}`];
        const pages = await Promise.all(
          candidates.map((file) => c.query({ kind, file, limit: 10 }, 0)),
        );
        const ids = [...new Set(pages.flatMap((p) => p.items.map((x) => x.id)))];
        if (ids.length === 1) {
          const doc = await c.get(ids[0]);
          if (doc) return renderDocument(doc, args);
        }
        if (ids.length > 1) {
          const ownPrefixes = [`${kind}/${args.corpus}/`, `${kind}/ietf-wg-${args.corpus}/`];
          const own = ids.filter((id) => ownPrefixes.some((p) => id.toLowerCase().startsWith(p)));
          if (own.length === 1) {
            const doc = await c.get(own[0]);
            if (doc) return renderDocument(doc, args);
          }
          throw new UserError(
            `Multiple matching ${kind} for #${num}: ${ids.join(", ")} (pass repo or full id)`,
          );
        }
      }
    }
    throw new UserError("Document not in the published snapshot");
  }
  async function readDraft(args: {
    corpus?: string;
    id: string;
    start: number;
    lines: number;
    section?: string;
  }) {
    const clean = args.id
      .trim()
      .replace(
        /^https?:\/\/(?:(?:www\.)?ietf\.org\/archive\/id|datatracker\.ietf\.org\/doc(?:\/html)?)\//i,
        "",
      )
      .replace(/\/+$/, "")
      .replace(/^drafts\//, "")
      .replace(/\.(?:txt|html)$/i, "");
    if (args.corpus) {
      try {
        const c = stub(args.corpus);
        let doc = (await c.get(args.id)) ?? (await c.get(`drafts/${clean}`));
        if (!doc && !/-\d{2}$/.test(clean)) {
          const matches = await c.query(
            {
              kind: "drafts",
              file: `drafts/${clean}-[0-9][0-9]`,
              limit: 200,
            },
            0,
          );
          const latest = matches.items.sort((a, b) => b.id.localeCompare(a.id))[0];
          doc = latest ? await c.get(latest.id) : null;
        }
        if (doc) return renderDocument(doc, args);
      } catch {
        // Corpus not published yet; fall through to live IETF archive.
      }
    }
    if (!/^draft-[a-z0-9-]+$/.test(clean))
      throw new UserError("Draft not found in snapshot and not a valid draft name");
    let revName = clean;
    if (!/-\d{2}$/.test(clean)) {
      const meta = await live(api("doc/document", { name: clean }));
      const row = meta.items[0] as { name?: string; rev?: string } | undefined;
      if (!row?.rev) throw new UserError(`Draft "${clean}" not found in Datatracker`);
      revName = `${row.name ?? clean}-${row.rev}`;
    }
    const url = `https://www.ietf.org/archive/id/${revName}.txt`;
    const fetched = await sharedFetch(env, url, "text/plain", 3600);
    return renderDocument(
      {
        id: `drafts/${revName}`,
        url,
        text: fetched.body,
        live: true,
        fetchedAt: new Date(fetched.fetchedAt).toISOString(),
      },
      args,
    );
  }
  const CONSENSUS_NOTE =
    "Search hits are ranked excerpts, not a measure of group consensus; check chair statements and read_ietf_interpretation_norms before characterizing consensus.";
  async function lexicalFallback(
    a: z.infer<typeof selection> & { query: string },
    reason:
      | "disabled"
      | "embed_failed"
      | "embedding_timeout"
      | "vectorize_failed"
      | "vectorize_empty"
      | "unindexed_corpus"
      | "unindexed_kind",
    warning: string,
    extra?: {
      excludeId?: string;
      indexing?: { indexed: number; eligible: number };
    },
  ) {
    const lex = await stub(a.corpus).search(a.query, a);
    const items = extra?.excludeId ? lex.items.filter((x) => x.id !== extra.excludeId) : lex.items;
    return {
      ...lex,
      items,
      mode: "lexical_fallback" as const,
      reason,
      ...(extra?.indexing ? { indexing: extra.indexing } : {}),
      warning: `${warning} ${CONSENSUS_NOTE}`,
    };
  }
  async function semantic(
    a: z.infer<typeof selection> & { query: string },
    opts?: {
      vector?: number[];
      embedFailed?: boolean;
      embedTimedOut?: boolean;
      passage?: boolean;
      excludeId?: string;
    },
  ) {
    if (a.kind && SKIP_INDEX_KINDS.has(a.kind))
      return lexicalFallback(
        a,
        "unindexed_kind",
        `Kind "${a.kind}" is not vector-indexed; this result uses lexical ranking.`,
        { excludeId: opts?.excludeId },
      );
    if (!env.AI || !env.VECTORS || env.EMBEDDINGS !== "on")
      return lexicalFallback(
        a,
        "disabled",
        "Semantic search is disabled; this result uses lexical ranking.",
        { excludeId: opts?.excludeId },
      );
    let vector = opts?.vector;
    if (!vector) {
      if (opts?.embedTimedOut)
        return lexicalFallback(
          a,
          "embedding_timeout",
          "Query embedding timed out; this result uses lexical ranking.",
          { excludeId: opts?.excludeId },
        );
      if (opts?.embedFailed)
        return lexicalFallback(
          a,
          "embed_failed",
          "Query embedding failed; this result uses lexical ranking.",
          { excludeId: opts?.excludeId },
        );
      try {
        vector = opts?.passage
          ? await embedPassageQuery(env, a.query)
          : await embedQuery(env, a.query);
      } catch (err) {
        if (err instanceof EmbedTimeoutError)
          return lexicalFallback(
            a,
            "embedding_timeout",
            "Query embedding timed out; this result uses lexical ranking.",
            { excludeId: opts?.excludeId },
          );
        return lexicalFallback(
          a,
          "embed_failed",
          "Query embedding failed; this result uses lexical ranking.",
          { excludeId: opts?.excludeId },
        );
      }
    }
    const filter = buildVectorFilter(a);
    const hasPostFilter = Boolean(
      a.author || a.contains || a.state || a.label || a.person || a.role || a.replyTo || a.thread,
    );
    const fastTopK = hasPostFilter
      ? MAX_TOPK_FAST
      : Math.min(MAX_TOPK_FAST, Math.max(a.limit * 4, 40));
    let matches: VectorizeMatches;
    try {
      matches = await withTimeout(
        env.VECTORS.query(vector, {
          namespace: a.corpus,
          topK: fastTopK,
          returnMetadata: "none",
          ...(filter ? { filter } : {}),
        }),
        Math.max(EMBED_TIMEOUT_MS, 7000),
      );
    } catch {
      return lexicalFallback(
        a,
        "vectorize_failed",
        "Vector search failed; this result uses lexical ranking.",
        { excludeId: opts?.excludeId },
      );
    }
    const vidHits: VectorIdHit[] = matches.matches.map((m) => ({
      vid: m.id,
      score: m.score,
    }));
    // Single DO RPC: resolves vector IDs via local vector_chunks and fuses with pre-filtered SQLite FTS5 via RRF.
    const lexQuery = opts?.passage ? undefined : a.query;
    let resolved = await stub(a.corpus).resolveChunks(vidHits, a, lexQuery, opts?.excludeId);
    let hitsCount = vidHits.length;
    if (resolved.needsMetadataFallback) {
      // Corpus not yet backfilled into vector_chunks: kick local backfill and fall back once to returnMetadata="all".
      stub(a.corpus)
        .kickIndex()
        .catch(() => {});
      const slowTopK =
        filter && hasPostFilter
          ? 30
          : hasPostFilter
            ? MAX_TOPK
            : Math.min(MAX_TOPK, Math.max(a.limit * 3, 15));
      try {
        matches = await withTimeout(
          env.VECTORS.query(vector, {
            namespace: a.corpus,
            topK: slowTopK,
            returnMetadata: "all",
            ...(filter ? { filter } : {}),
          }),
          Math.max(EMBED_TIMEOUT_MS, 7000),
        );
        const metaHits: ChunkHit[] = [];
        for (const match of matches.matches) {
          const id = match.metadata?.document;
          const docHash = match.metadata?.hash;
          if (typeof id !== "string" || typeof docHash !== "string") continue;
          if (opts?.excludeId && id === opts.excludeId) continue;
          const startLine = Number(match.metadata?.startLine ?? 1);
          const endLine = Number(match.metadata?.endLine ?? startLine);
          metaHits.push({
            id,
            hash: docHash,
            score: match.score,
            startLine: Number.isFinite(startLine) && startLine >= 1 ? startLine : 1,
            endLine: Number.isFinite(endLine) && endLine >= 1 ? endLine : 1,
          });
        }
        hitsCount = metaHits.length;
        resolved = await stub(a.corpus).resolveChunks(metaHits, a, lexQuery, opts?.excludeId);
      } catch {
        return lexicalFallback(
          a,
          "vectorize_failed",
          "Vector search failed; this result uses lexical ranking.",
          { excludeId: opts?.excludeId },
        );
      }
    }
    const indexing = {
      indexed: resolved.indexed,
      eligible: resolved.eligible,
    };
    const provenance = {
      ...(resolved.published ? { published: resolved.published } : {}),
      ...(resolved.ageDays !== undefined ? { ageDays: resolved.ageDays } : {}),
      ...(resolved.stale ? { stale: true } : {}),
    };
    const fallbackFromResolved = (
      reason: "unindexed_corpus" | "vectorize_empty",
      warning: string,
    ) =>
      lexQuery
        ? {
            items: opts?.excludeId
              ? resolved.items.filter((x) => x.id !== opts.excludeId)
              : resolved.items,
            version: resolved.version,
            ...provenance,
            mode: "lexical_fallback" as const,
            reason,
            indexing,
            exhaustive: false,
            warning: `${warning} ${CONSENSUS_NOTE}`,
          }
        : lexicalFallback(a, reason, warning, { excludeId: opts?.excludeId, indexing });
    if (resolved.eligible > 0 && resolved.indexed === 0)
      return fallbackFromResolved(
        "unindexed_corpus",
        "Corpus is not yet vector-indexed; this result uses lexical ranking while background indexing runs.",
      );
    if (
      resolved.semanticCount === 0 &&
      resolved.eligible > 0 &&
      (matches.matches.length === 0 || (hitsCount > 0 && !hasPostFilter && !opts?.excludeId))
    )
      return fallbackFromResolved(
        "vectorize_empty",
        "Vector search returned no matches for the current snapshot; this result uses lexical ranking.",
      );
    if (resolved.indexed < resolved.eligible)
      return {
        items: resolved.items,
        version: resolved.version,
        ...provenance,
        mode: "semantic" as const,
        reason: "partially_indexed" as const,
        indexing,
        exhaustive: false,
        warning: `Vector indexing is still in progress (hybrid search fused with lexical index); a miss is not evidence of absence. ${CONSENSUS_NOTE}`,
      };
    return {
      items: resolved.items,
      version: resolved.version,
      ...provenance,
      mode: "semantic" as const,
      indexing,
      exhaustive: false,
      warning: `Hybrid semantic+lexical search is eventually consistent and ranks passages; a miss is not evidence of absence. ${CONSENSUS_NOTE}`,
    };
  }
  const defs: Record<string, Definition> = {
    list_corpora: {
      description:
        "List shared configured corpora. Inspect overview for actual published coverage.",
      schema: z.object({}),
      run: async () => registry.list(),
    },
    overview: {
      description: "Published coverage by source, dates, and snapshot identity.",
      schema: corpus,
      run: async (a) => {
        const ov = await stub(a.corpus).overview();
        if (!ov.leadership?.length) return ov;
        const leadership = await Promise.all(
          ov.leadership.map(async (entry) => {
            const { personId, ...rest } = entry;
            if (personId && (rest.name.includes("@") || /^\d+$/.test(rest.name))) {
              const resolved = await resolvePersonName(env, personId);
              if (resolved) return { ...rest, name: resolved };
            }
            return rest;
          }),
        );
        return { ...ov, leadership };
      },
    },
    chunks: {
      description:
        "Page through structured records for joins and filtering. Sender and reply graph are explicit. Use count for totals; never infer totals from a capped page.",
      schema: selection.extend({
        chars: z.number().int().min(0).max(20000).default(2000),
      }),
      run: async (a) => stub(a.corpus).query(a, a.chars),
    },
    count: {
      description: "Exact count over published records matching filters; no model invocation.",
      schema: selection,
      run: async (a) => stub(a.corpus).count(a),
    },
    read_file_section: {
      description:
        "Read verbatim clean text (mail threads, issues, extracted PDFs, minutes, drafts) from the corpus snapshot by record id, citation url, or bare issue/PR number (e.g. '#163' with optional repo='org/repo'). Use this instead of web-browsing returned URLs; section='outline' lists sections. Reports partial reads.",
      schema: read.extend({ repo: z.string().min(1).max(200).optional() }),
      run: readDocument,
    },
    grep_corpus: {
      description:
        "Literal or regex search with explicit denominator, pagination, and coverage. No semantic inference. Literal mode is case-insensitive; regex mode uses linear-time RE2 syntax (no backreferences or lookahead), multiline, and scans up to 8 MB per page. Returned url is for user citations only — read full text with read_file_section.",
      schema: selection.extend({
        pattern: text,
        regex: z.boolean().default(false),
        ignoreCase: z.boolean().default(true),
      }),
      run: async (a) => {
        if (a.regex) {
          const page = await stub(a.corpus).scan(a.pattern, a.ignoreCase, a);
          return {
            ...page,
            scope:
              "Matches cover only the records scanned in this page; follow nextOffset until null before claiming absence.",
          };
        }
        return {
          ...(await stub(a.corpus).grep(a.pattern, a)),
          scope:
            "Published snapshot and supplied filters only; a zero is not a claim about ungathered sources.",
        };
      },
    },
    read_digest: {
      description:
        "Structured catalogue of issues, pulls, drafts (latest revision per draft by default), threads (grouped into threads with message/participant counts), people (with roles and affiliations), meetings, ballots or timeline. Supports role filter (e.g. 'Chair', 'Editor'), sort (recent/oldest; plus messages/participants for threads), min_messages for threads, and include_old_revisions for drafts.",
      schema: selection.extend({
        sort: z.enum(["recent", "oldest", "messages", "participants"]).optional(),
        min_messages: z.number().int().min(1).max(10000).optional(),
        include_old_revisions: z.boolean().optional(),
      }),
      run: async (a) => {
        if (a.kind === "threads") return stub(a.corpus).threads(a);
        if (a.min_messages !== undefined || a.sort === "messages" || a.sort === "participants")
          throw new UserError(
            "min_messages and messages/participants sort apply only when kind='threads'",
          );
        if (a.kind === "people") return stub(a.corpus).people(a);
        const queryArgs =
          a.kind === "drafts" && a.include_old_revisions === undefined
            ? { ...a, include_old_revisions: false }
            : a;
        const page = await stub(a.corpus).query(queryArgs, 0);
        return {
          ...page,
          items: page.items.map((item) => {
            const {
              text: _t,
              partial: _p,
              metadata,
              ...d
            } = item as typeof item & {
              partial?: boolean;
              metadata?: Record<string, unknown>;
            };
            if (d.kind === "drafts") return d;
            const clean = compactMetadata(d.kind, metadata);
            return clean && Object.keys(clean).length ? { ...d, metadata: clean } : d;
          }),
        };
      },
    },
    list_labels: {
      description:
        "Distinct GitHub issue labels and counts across the corpus, sorted by frequency.",
      schema: selection,
      run: async (a) => stub(a.corpus).labels(a),
    },
    get_draft: {
      description:
        "Read clean plain-text Internet-Draft by gathered ID, draft name, or Datatracker/ietf.org draft URL (e.g. 'draft-ietf-httpbis-...' with or without revision). Reads from the corpus snapshot first, falling back to live IETF archive if not gathered yet; prefer this over web browsing.",
      schema: z.object({
        corpus: Name.optional(),
        id: text,
        start: z.number().int().min(1).default(1),
        lines: z.number().int().min(1).max(500).default(200),
        section: z.string().max(80).optional(),
      }),
      openWorld: true,
      run: readDraft,
    },
    read_minutes: {
      description:
        "Read meeting artifacts by ID or meeting code (e.g. '127', 'ietf127', or full record ID). Supports kind='minutes' (default), 'transcripts', 'bluesheets', 'polls', or 'auto-minutes'. Official registered Datatracker minutes always take precedence; falls back to AI-generated Markdown/HTML minutes from ietfminutes.org only when official minutes are not yet posted.",
      schema: read.extend({
        kind: z.enum(["minutes", "transcripts", "bluesheets", "polls", "auto-minutes"]).optional(),
      }),
      openWorld: true,
      run: async (a) => {
        const c = stub(a.corpus);
        const autoWarning =
          "Unofficial AI-generated minutes from ietfminutes.org (not registered IETF minutes; verify against official Datatracker minutes or transcripts when available).";
        const renderAuto = (doc: Document) => {
          const m = (doc.metadata ?? {}) as Record<string, unknown>;
          return {
            ...renderDocument(doc, a),
            unofficial: true,
            source: "ietfminutes.org",
            markdownUrl: m.markdownUrl ?? doc.url,
            htmlUrl: m.htmlUrl ?? doc.url.replace(/\.txt$/, ".html"),
            warning: autoWarning,
          };
        };
        const direct = await c.get(a.id, /^https?:\/\//i.test(a.id));
        if (direct)
          return direct.kind === "auto-minutes" ? renderAuto(direct) : renderDocument(direct, a);
        const raw = a.id.trim();
        const numMatch = /^(?:ietf)?(\d{1,4})$/i.exec(raw);
        const code = numMatch?.[1] ?? raw;
        const targetKind = a.kind ?? "minutes";
        const findByKind = async (kind: string) => {
          const matches = await c.query({ kind, file: `*${code}*`, limit: 10 }, 0);
          if (matches.items.length === 1) {
            const doc = await c.get(matches.items[0].id);
            if (doc) return doc;
          }
          if (matches.items.length > 1)
            throw new UserError(
              `Multiple ${kind} match "${raw}": ${matches.items.map((x) => x.id).join(", ")}`,
            );
          return undefined;
        };
        // Official registered minutes (or explicitly requested kind) always win first.
        const primary = await findByKind(targetKind);
        if (primary)
          return primary.kind === "auto-minutes" ? renderAuto(primary) : renderDocument(primary, a);
        // Only fall back to ietfminutes.org when official minutes are missing or auto-minutes was explicitly requested.
        if (targetKind === "minutes" || targetKind === "auto-minutes") {
          if (targetKind === "minutes") {
            const gatheredAuto = await findByKind("auto-minutes");
            if (gatheredAuto) return renderAuto(gatheredAuto);
          }
          if (numMatch && Number(code) >= 112 && /^[a-z][a-z0-9._-]+$/.test(a.corpus)) {
            const markdownUrl = `https://ietfminutes.org/minutes/ietf${code}/${a.corpus}.txt`;
            const htmlUrl = `https://ietfminutes.org/minutes/ietf${code}/${a.corpus}.html`;
            try {
              const fetched = await sharedFetch(env, markdownUrl, "text/plain", 900);
              return renderAuto({
                id: `meetings/${code}/auto-minutes-${code}-${a.corpus}`,
                kind: "auto-minutes",
                title: `Auto-generated minutes for IETF ${code} ${a.corpus} (ietfminutes.org, AI-generated, unofficial)`,
                text: fetched.body,
                url: markdownUrl,
                metadata: {
                  meeting: code,
                  group: a.corpus,
                  source: "ietfminutes.org",
                  unofficial: true,
                  markdownUrl,
                  htmlUrl,
                },
              });
            } catch {
              // Not available on ietfminutes.org; fall through to standard not-found error.
            }
          }
        }
        throw new UserError("Document not in the published snapshot");
      },
    },
    draft_status: {
      description:
        "Current Datatracker document status with resolved state names (status, wgState), published RFC number if published, revision, and RFC Editor publication queue status (if enqueued). Trailing -NN revision suffix is stripped automatically.",
      schema: z.object({ name: z.string().regex(/^draft-[a-z0-9-]+$/) }),
      openWorld: true,
      run: async (a) => {
        const draft = stripDraftRev(a.name);
        const [dt, queue, statesMap] = await Promise.all([
          live(api("doc/document", { name: draft })),
          loadRfcQueue(env).catch((err) => ({
            error: publicError(err, operator),
          })),
          loadDtStates(env).catch(() => null),
        ]);
        const first = dt.items[0] as Record<string, unknown> | undefined;
        let rfcNumber: number | null = null;
        if (first) {
          const rawStates = Array.isArray(first.states) ? first.states : [];
          const looksPublished =
            statesMap &&
            rawStates.some((u) => {
              const s = typeof u === "string" ? statesMap.get(u) : undefined;
              return s?.slug === "rfc" || s?.slug === "pub";
            });
          if (looksPublished) {
            try {
              const rel = await live(
                api("doc/relateddocument", {
                  source__name: draft,
                  relationship__slug: "became_rfc",
                }),
              );
              const target = String(
                (rel.items[0] as { target?: string } | undefined)?.target ?? "",
              );
              const m = /\/rfc(\d+)\/?$/i.exec(target);
              if (m) rfcNumber = Number(m[1]);
            } catch {
              // Best-effort RFC number resolution.
            }
          }
        }
        const items = (dt.items as Record<string, unknown>[]).map((row) =>
          normalizeDraftItem(row, statesMap, rfcNumber),
        );
        if ("error" in queue) return { ...dt, items, rfcEditorQueueError: queue.error };
        return {
          ...dt,
          items,
          rfcEditorQueue: queue.byDraft.get(draft) ?? null,
          rfcEditorQueueTimestamp: queue.timestampIso,
        };
      },
    },
    rfc_editor_queue: {
      description:
        "Live RFC Editor publication queue from queue.rfc-editor.org/api/v1/queue/index.json (cached 15 min), filterable by draft, group, stream, disposition, or cluster.",
      schema: z.object({
        draft: z
          .string()
          .regex(/^draft-[a-z0-9-]+$/)
          .optional(),
        group: Name.optional(),
        stream: z.string().max(40).optional(),
        disposition: z.string().max(40).optional(),
        cluster: z.number().int().positive().optional(),
        limit: z.number().int().min(1).max(100).default(50),
      }),
      openWorld: true,
      run: async (a) => {
        const queue = await loadRfcQueue(env);
        const draft = a.draft ? stripDraftRev(a.draft) : undefined;
        const matched = draft
          ? queue.byDraft.has(draft)
            ? [queue.byDraft.get(draft)!]
            : []
          : queue.items.filter(
              (item) =>
                (!a.group || item.group.toLowerCase() === a.group) &&
                (!a.stream || item.stream.toLowerCase() === a.stream.toLowerCase()) &&
                (!a.disposition ||
                  item.disposition.toLowerCase() === a.disposition.toLowerCase()) &&
                (!a.cluster || item.clusters.includes(a.cluster)),
            );
        return {
          source: RFC_QUEUE_URL,
          timestampIso: queue.timestampIso,
          total: matched.length,
          truncated: matched.length > a.limit,
          items: matched.slice(0, a.limit),
        };
      },
    },
    recent_drafts: {
      description:
        "Live recently posted Internet-Draft submissions from Datatracker's submit/submission API (cached 5 min). For full-text/semantic search over recent drafts, query the daily recent-drafts corpus.",
      schema: z.object({
        days: z.number().int().min(1).max(90).default(7),
        since: DateString.optional(),
        newOnly: z.boolean().default(false),
        limit: z.number().int().min(1).max(100).default(50),
      }),
      openWorld: true,
      run: async (a) => {
        const cutoff =
          a.since ?? new Date(Date.now() - a.days * 86400_000).toISOString().slice(0, 10);
        const page = await live(
          api("submit/submission", {
            state: "posted",
            submission_date__gte: cutoff,
            order_by: "-id",
            limit: String(a.limit),
            ...(a.newOnly ? { rev: "00" } : {}),
          }),
        );
        return {
          since: cutoff,
          newOnly: a.newOnly,
          items: page.items.map((r) => ({
            name: r.name,
            rev: r.rev,
            title: r.title,
            date: r.submission_date ?? r.document_date,
            pages: r.pages,
            abstract: typeof r.abstract === "string" ? r.abstract.slice(0, 500) : undefined,
            url: `https://www.ietf.org/archive/id/${r.name}-${r.rev}.txt`,
          })),
          next: page.next,
          complete: page.complete,
          fetchedAt: page.fetchedAt,
          source: page.source,
        };
      },
    },
    draft_authors: {
      description:
        "Datatracker authors for a draft, preserving person identifiers and email addresses.",
      schema: z.object({ name: z.string().regex(/^draft-[a-z0-9-]+$/) }),
      openWorld: true,
      run: async (a) => {
        const page = await live(
          api("doc/documentauthor", { document__name: stripDraftRev(a.name) }),
        );
        return {
          ...page,
          items: page.items.map((r) => ({
            order: r.order ?? null,
            personId: slug(r.person),
            email: slug(r.email),
            affiliation: r.affiliation ?? "",
            country: r.country ?? "",
          })),
        };
      },
    },
    review_record: {
      description:
        "Live reviews and ballot records including reviewed revisions. Pagination and outages are explicit.",
      schema: z.object({ name: z.string().regex(/^draft-[a-z0-9-]+$/) }),
      openWorld: true,
      run: async (a) => {
        const draft = stripDraftRev(a.name);
        const [document, reviews, ballots] = await Promise.all([
          live(api("doc/document", { name: draft })),
          live(
            api("review/reviewassignment", {
              review_request__doc__name: draft,
            }),
          ),
          live(api("doc/ballotpositiondocevent", { doc__name: draft })),
        ]);
        return {
          document: {
            ...document,
            items: document.items.map((d) => ({
              name: d.name,
              rev: d.rev,
              title: d.title,
              expires: d.expires,
              pages: d.pages,
              rfc: d.rfc,
              stream: slug(d.stream),
              intendedStdLevel: slug(d.intended_std_level),
              group: slug(d.group),
              shepherd: slug(d.shepherd),
              ad: slug(d.ad),
              states: Array.isArray(d.states) ? d.states.map(slug) : [],
            })),
          },
          reviews: {
            ...reviews,
            items: reviews.items.map((r) => ({
              id: r.id,
              rev: r.reviewed_rev ?? null,
              state: slug(r.state),
              result: slug(r.result),
              reviewer: slug(r.reviewer),
              review: slug(r.review),
              assigned: r.assigned_on ?? null,
              completed: r.completed_on ?? null,
              url: r.mailarch_url ?? null,
            })),
          },
          ballots: {
            ...ballots,
            items: ballots.items.map((b) => ({
              rev: b.rev ?? null,
              position: slug(b.pos),
              balloter: slug(b.balloter),
              time: b.time ?? null,
              desc: b.desc ?? null,
              ...(typeof b.comment === "string" && b.comment
                ? { comment: b.comment.slice(0, 300) }
                : {}),
              ...(typeof b.discuss === "string" && b.discuss
                ? { discuss: b.discuss.slice(0, 300) }
                : {}),
            })),
          },
        };
      },
    },
    meeting_schedule: {
      description:
        "Live sessions for a group (newest first); follow next pages for complete schedules.",
      schema: z.object({ group: Name, since: DateString.optional() }),
      openWorld: true,
      run: async (a) => {
        const page = await live(
          api("meeting/session", {
            group__acronym: a.group,
            order_by: "-id",
            ...(a.since ? { meeting__date__gte: a.since } : {}),
          }),
        );
        return {
          ...page,
          items: page.items.map((s) => ({
            id: s.id,
            meeting: slug(s.meeting),
            name: s.name ?? "",
            short: s.short ?? "",
            type: slug(s.type),
            status: slug(s.status),
            duration: s.requested_duration ?? null,
            attendees: s.attendees ?? null,
            ...(typeof s.agenda_note === "string" && s.agenda_note
              ? { agendaNote: s.agenda_note.slice(0, 200) }
              : {}),
            materialsCount: Array.isArray(s.materials) ? s.materials.length : 0,
          })),
        };
      },
    },
    meeting_agenda: {
      description:
        "Live sessions at one IETF meeting (or interim) from Datatracker plus the official Datatracker agendaUrl to open in a browser. Omit meeting to resolve the current or next IETF meeting automatically. Filterable by group acronyms and/or venue-local date.",
      schema: z.object({
        meeting: z
          .string()
          .regex(/^(\d{1,4}|interim-\d{4}-[a-z0-9-]+-\d{2})$/)
          .optional(),
        groups: z
          .array(z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,99}$/))
          .max(50)
          .optional(),
        date: DateString.optional(),
      }),
      openWorld: true,
      run: async (a) => {
        let meeting = a.meeting;
        let autoTimeZone: string | undefined;
        if (!meeting) {
          const cutoff = new Date(Date.now() - 7 * 86400_000).toISOString().slice(0, 10);
          const listRes = await sharedFetch(
            env,
            api("meeting/meeting", {
              type: "ietf",
              date__gte: cutoff,
              limit: "10",
            }),
            "application/json",
            3600,
          );
          const upcoming = (
            parsePage(listRes.body).rows as {
              number?: string;
              date?: string;
              time_zone?: string;
            }[]
          )
            .filter((m) => m.number && m.date)
            .sort((x, y) => String(x.date).localeCompare(String(y.date)))[0];
          if (!upcoming?.number)
            throw new UserError(
              `No current or upcoming IETF meeting found; see ${DT}/meeting/upcoming`,
            );
          meeting = String(upcoming.number);
          autoTimeZone = upcoming.time_zone || undefined;
        }
        const source = `${DT}/meeting/${meeting}/agenda.json`;
        const [agendaOutcome, metaOutcome] = await Promise.allSettled([
          sharedFetch(env, source, "application/json", 300),
          autoTimeZone
            ? Promise.resolve(null)
            : sharedFetch(
                env,
                api("meeting/meeting", { number: meeting }),
                "application/json",
                86400,
              ),
        ]);
        if (agendaOutcome.status === "rejected") {
          const error = agendaOutcome.reason;
          if (/\breturned 404\b/.test(String(error))) {
            const label = /^\d+$/.test(meeting) ? `IETF ${meeting}` : meeting;
            throw new UserError(
              `No published agenda for ${label}; see ${DT}/meeting/${meeting}/agenda/ or ${DT}/meeting/upcoming`,
            );
          }
          throw error;
        }
        const agendaRes = agendaOutcome.value;
        const metaObj =
          metaOutcome.status === "fulfilled" && metaOutcome.value
            ? (parsePage(metaOutcome.value.body).rows[0] as { time_zone?: string } | undefined)
            : undefined;
        const timeZone = autoTimeZone || metaObj?.time_zone || "UTC";
        type AgendaRow = {
          objtype?: string;
          status?: string;
          group?: { acronym?: string } | string;
          name?: string;
          start?: string;
          duration?: string;
          location?: string | null;
          is_bof?: boolean;
          bof?: boolean;
          agenda?: string | null;
        };
        const raw = JSON.parse(agendaRes.body) as AgendaRow[] | Record<string, AgendaRow[]>;
        const rows: AgendaRow[] = Array.isArray(raw)
          ? raw
          : Array.isArray(raw?.[meeting])
            ? raw[meeting]
            : ((Object.values(raw ?? {}).find(Array.isArray) as AgendaRow[] | undefined) ?? []);
        const liveRows = rows.filter(
          (r) => r.objtype === "session" && r.status !== "canceled" && r.status !== "resched",
        );
        const acronymOf = (r: AgendaRow) =>
          (typeof r.group === "string" ? r.group : (r.group?.acronym ?? "")).toLowerCase();
        const wanted: string[] | undefined = a.groups?.length
          ? [...new Set<string>(a.groups.map((g: string) => g.toLowerCase()))]
          : undefined;
        const wantedSet = wanted ? new Set(wanted) : undefined;
        const present = new Set(liveRows.map(acronymOf).filter(Boolean));
        const notFound = wanted ? wanted.filter((g) => !present.has(g)) : [];
        const matched = liveRows
          .filter((r) => {
            if (wantedSet && !wantedSet.has(acronymOf(r))) return false;
            if (a.date && (!r.start || localDate(r.start, timeZone) !== a.date)) return false;
            return true;
          })
          .map((r) => ({
            group: acronymOf(r),
            name: String(r.name ?? ""),
            start: typeof r.start === "string" ? r.start : null,
            duration: typeof r.duration === "string" ? r.duration : null,
            room: typeof r.location === "string" ? r.location : null,
            bof: Boolean(r.is_bof ?? r.bof),
            agenda: typeof r.agenda === "string" ? r.agenda : null,
          }))
          .sort(
            (x, y) =>
              (x.start ?? "").localeCompare(y.start ?? "") || x.group.localeCompare(y.group),
          );
        const MAX_SESSIONS = 100;
        const truncated = matched.length > MAX_SESSIONS;
        const agendaUrl = wanted?.length
          ? `${DT}/meeting/${meeting}/agenda/?show=${encodeURIComponent(wanted.join(","))}`
          : `${DT}/meeting/${meeting}/agenda/`;
        return {
          meeting,
          agendaUrl,
          upcomingMeetingsUrl: `${DT}/meeting/upcoming`,
          timeZone,
          sessions: truncated ? matched.slice(0, MAX_SESSIONS) : matched,
          notFound,
          fetchedAt: new Date(agendaRes.fetchedAt).toISOString(),
          source,
          ...(truncated
            ? {
                truncated: true,
                reason: `Returned first ${MAX_SESSIONS} of ${matched.length} matching sessions; filter by groups or date to narrow results.`,
              }
            : {}),
        };
      },
    },
    get_group_info: {
      description:
        "Current chartered group or public IETF mailing list metadata from Datatracker/Mailarchive, with resolved state, type, charter URL, leadership (chairs, AD), and clickable mailing list subscribeUrl/archiveUrl. Not evidence of discussion or consensus.",
      schema: z.object({ group: Name }),
      openWorld: true,
      run: async (a) => {
        const [page, rolesPage] = await Promise.all([
          live(api("group/group", { acronym: a.group })),
          live(api("group/role", { group__acronym: a.group, name__in: "chair,ad,secr" })).catch(
            () => null,
          ),
        ]);
        if (page.items.length) {
          const roleRows = (rolesPage?.items ?? []) as Array<{
            name?: string;
            person?: string;
            email?: string;
          }>;
          const resolvedRoles = await Promise.all(
            roleRows.map(async (r) => {
              const roleSlug = String(r.name ?? "")
                .replace(/\/+$/, "")
                .split("/")
                .pop();
              const email = String(r.email ?? "")
                .replace(/\/+$/, "")
                .split("/")
                .pop();
              const name = (r.person ? await resolvePersonName(env, r.person) : undefined) ?? email;
              return { roleSlug, name, ...(email ? { email } : {}) };
            }),
          );
          const pickRole = (slug: string) =>
            resolvedRoles
              .filter((r) => r.roleSlug === slug && r.name)
              .map(({ name, email }) => ({ name, ...(email ? { email } : {}) }));
          const chairs = pickRole("chair");
          const ads = pickRole("ad");
          const secretaries = pickRole("secr");
          const uriTail = (v: unknown) =>
            typeof v === "string" ? v.replace(/\/+$/, "").split("/").pop() : undefined;
          return {
            ...page,
            items: page.items.map((g) => {
              const charterSlug = uriTail(g.charter);
              return {
                acronym: g.acronym ?? a.group,
                name: g.name,
                type: uriTail(g.type) ?? g.type,
                state: uriTail(g.state) ?? g.state,
                ...(g.description ? { description: g.description } : {}),
                ...(chairs.length ? { chairs } : {}),
                ...(ads.length ? { ad: ads.length === 1 ? ads[0] : ads } : {}),
                ...(secretaries.length ? { secretaries } : {}),
                ...(charterSlug ? { charterUrl: `${DT}/doc/${charterSlug}/` } : {}),
                aboutUrl: `${DT}/group/${g.acronym ?? a.group}/about/`,
                listEmail: g.list_email ?? null,
                subscribeUrl: subscribeUrlFor(g.list_subscribe, g.list_email),
                archiveUrl: g.list_archive ?? null,
                ...(g.time ? { updated: g.time } : {}),
              };
            }),
          };
        }
        // Standalone public IETF mailing list (not a chartered group, e.g. ai-in-standards).
        try {
          const res = await sharedFetch(
            env,
            `https://mailarchive.ietf.org/api/v1/stats/msg_counts/?list=${encodeURIComponent(a.group)}`,
            "application/json",
            300,
          );
          const data = JSON.parse(res.body) as {
            msg_counts?: Record<string, number>;
          };
          if (Object.hasOwn(data.msg_counts ?? {}, a.group))
            return {
              ...page,
              items: [
                {
                  acronym: a.group,
                  kind: "mailing_list",
                  listEmail: `${a.group}@ietf.org`,
                  subscribeUrl: `https://www.ietf.org/mailman/listinfo/${a.group}`,
                  archiveUrl: `https://mailarchive.ietf.org/arch/browse/${a.group}/`,
                  messageCount: data.msg_counts![a.group],
                },
              ],
            };
        } catch (err) {
          if (!/\breturned 404\b/.test(String(err))) throw err;
        }
        return page;
      },
    },
    format_ietf_comments: {
      description:
        "Format and validate draft review comments (Discuss, Comments, Nits) in mnot/ietf-comments Markdown format (https://github.com/mnot/ietf-comments) for direct GitHub issue filing or Datatracker submission. Optionally checks > blockquotes against the draft text.",
      schema: z.object({
        draft: z.string().regex(/^draft-[a-z0-9-]+$/),
        title: z.string().min(1).max(200).optional(),
        reviewer: z.string().min(1).max(120).optional(),
        cc: z
          .string()
          .regex(/^@?[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,38})$/)
          .optional(),
        intro: z.string().max(4000).optional(),
        discuss: z.array(CommentEntry).max(50).default([]),
        comments: z.array(CommentEntry).max(100).default([]),
        nits: z.array(CommentEntry).max(100).default([]),
        verifyQuotes: z.boolean().default(false),
        corpus: Name.optional(),
      }),
      openWorld: false,
      run: async (a) => {
        const warnings: string[] = [];
        if (!/-\d{2}$/.test(a.draft))
          warnings.push(
            "Draft name omits a -NN revision suffix; ietf-comments expects the reviewed revision (e.g. draft-example-03).",
          );
        const heading =
          a.title ??
          (a.reviewer ? `${a.reviewer} comments for ${a.draft}` : `Review of ${a.draft}`);
        const lines: string[] = [`# ${heading}`];
        if (a.cc) lines.push(`CC @${a.cc.replace(/^@/, "")}`);
        if (a.intro?.trim()) lines.push("", a.intro.trim());
        const groups: [string, z.infer<typeof CommentEntry>[]][] = [
          ["Discuss", a.discuss],
          ["Comments", a.comments],
          ["Nits", a.nits],
        ];
        for (const [label, entries] of groups) {
          if (!entries.length) continue;
          lines.push("", `## ${label}`);
          for (const entry of entries)
            lines.push("", `### ${entry.title.trim()}`, "", entry.body.trim());
        }
        const total = a.discuss.length + a.comments.length + a.nits.length;
        if (total === 0) warnings.push("Review has no discuss, comments, or nits entries yet.");
        let quotesChecked = 0;
        const quotesUnmatched: {
          section: string;
          title: string;
          quote: string;
        }[] = [];
        if (a.verifyQuotes && total > 0) {
          const doc = (await readDraft({
            corpus: a.corpus,
            id: a.draft,
            start: 1,
            lines: 50000,
          })) as { text: string };
          const haystack = normalizeWs(doc.text);
          for (const [label, entries] of groups) {
            for (const entry of entries) {
              for (const q of extractBlockquotes(entry.body)) {
                quotesChecked++;
                if (!haystack.includes(normalizeWs(q)))
                  quotesUnmatched.push({
                    section: label,
                    title: entry.title,
                    quote: q.slice(0, 200),
                  });
              }
            }
          }
          if (quotesUnmatched.length)
            warnings.push(
              `${quotesUnmatched.length} of ${quotesChecked} blockquote(s) did not match the draft text verbatim.`,
            );
        }
        return {
          draft: a.draft,
          markdown: `${lines.join("\n")}\n`,
          counts: {
            discuss: a.discuss.length,
            comments: a.comments.length,
            nits: a.nits.length,
            total,
          },
          warnings,
          ...(a.verifyQuotes ? { quotesChecked, quotesUnmatched } : {}),
          formatUrl: "https://github.com/mnot/ietf-comments/blob/main/format.md",
          validatorUrl: "https://mnot.github.io/ietf-comments/",
          cliHint: `ietf-comments -g <owner/repo> ${a.draft}-review.md -a`,
        };
      },
    },
    list_milestones: {
      description: "Live group milestones; dates are targets, not completed work.",
      schema: z.object({ group: Name }),
      openWorld: true,
      run: async (a) => {
        const page = await live(api("group/groupmilestone", { group__acronym: a.group }));
        return {
          ...page,
          items: page.items.map((m) => ({
            id: m.id,
            desc: m.desc ?? "",
            due: m.due ?? null,
            state: slug(m.state),
            resolved: m.resolved ?? "",
            docs: Array.isArray(m.docs) ? m.docs.map(slug) : [],
          })),
        };
      },
    },
    group_timeline: {
      description: "Recorded Datatracker group lifecycle events (newest first).",
      schema: z.object({
        group: Name,
        limit: z.number().int().min(1).max(100).default(50),
      }),
      openWorld: true,
      run: async (a) => {
        const page = await live(
          api("group/groupevent", {
            group__acronym: a.group,
            order_by: "-id",
            limit: String(a.limit),
          }),
        );
        return {
          ...page,
          items: page.items.map((e) => ({
            id: e.id,
            time: e.time ?? null,
            type: e.type ?? null,
            desc: typeof e.desc === "string" ? e.desc.slice(0, 300) : "",
            by: slug(e.by),
          })),
        };
      },
    },
    find_efforts: {
      description:
        "Find chartered IETF/IRTF efforts by searching the gathered groups and charters mirror.",
      schema: z.object({
        query: text,
        limit: z.number().int().min(1).max(100).default(20),
      }),
      run: async (a) => {
        const res = await stub("groups").search(a.query, a, 300);
        return {
          ...res,
          items: res.items.map(({ id, kind, title, url, date, score, text: excerpt, partial }) => ({
            id,
            kind,
            title,
            url,
            date,
            score,
            excerpt,
            partial,
          })),
        };
      },
    },
    get_rfc_info: {
      description:
        "RFC Editor metadata (status, updates, obsoletes) plus the full reference graph from rfc.fyi: this RFC's normative and informative references and every RFC citing it. Does not return RFC text.",
      schema: z.object({ rfc: RfcNumber }),
      openWorld: true,
      run: async (a) => {
        const loadGraph = async (): Promise<RfcGraph> => {
          // The graph is 1.8 MB; keep the parsed copy and reverse index per isolate for an hour.
          if (!rfcGraph || Date.now() - rfcGraph.at > 3600_000) {
            const g = await sharedFetch(
              env,
              "https://rfc.fyi/var/refs.json",
              "application/json",
              86400,
            );
            rfcGraph = buildRfcGraph(JSON.parse(g.body));
          }
          return rfcGraph;
        };
        const [r, graph] = await Promise.all([
          sharedFetch(env, `https://www.rfc-editor.org/rfc/rfc${a.rfc}.json`),
          loadGraph().catch((err) => ({ error: publicError(err, operator) })),
        ]);
        const base = JSON.parse(r.body);
        if ("error" in graph)
          return {
            ...base,
            references: null,
            citedBy: null,
            graphSource: "https://rfc.fyi/var/refs.json",
            graphError: graph.error,
            fetchedAt: r.fetchedAt,
          };
        const key = String(a.rfc);
        const own = graph.refs[key] ?? {};
        const citedNormative = graph.citedNormative.get(key) ?? [];
        const citedInformative = graph.citedInformative.get(key) ?? [];
        const numbers = (x?: string[]) => (x ?? []).map(Number).sort((p, q) => p - q);
        return {
          ...base,
          references: {
            normative: numbers(own.normative),
            informative: numbers(own.informative),
          },
          citedBy: {
            normative: citedNormative,
            informative: citedInformative,
            count: citedNormative.length + citedInformative.length,
          },
          graphSource: "https://rfc.fyi/var/refs.json",
          fetchedAt: r.fetchedAt,
        };
      },
    },
    search_rfcs: {
      description:
        "Search published RFCs. mode='text' (default) searches RFC text semantically/lexically (optionally scoped to one rfc number); mode='index' returns compact RFC catalogue metadata (status, obsoletedBy, abstract).",
      schema: z.object({
        query: text,
        mode: z.enum(["text", "index"]).default("text"),
        rfc: RfcNumber.optional(),
        limit: z.number().int().min(1).max(100).default(10),
      }),
      run: async (a) => {
        if (a.mode === "index") {
          const res = await stub("rfcs").search(
            a.query,
            { limit: a.limit, ...(a.rfc ? { file: `rfcs/rfc${a.rfc}` } : {}) },
            0,
          );
          return {
            ...res,
            items: res.items.map((d) => {
              const m = d.metadata as Record<string, unknown>;
              return {
                id: d.id,
                rfc: m.doc_id ?? d.id.replace(/^rfcs\//, "").toUpperCase(),
                title: d.title,
                url: d.url,
                status: m.status ?? d.state,
                pubDate: m.pub_date ?? "",
                obsoletedBy: Array.isArray(m.obsoleted_by) ? m.obsoleted_by : [],
                updatedBy: Array.isArray(m.updated_by) ? m.updated_by : [],
                score: d.score,
                ...(typeof m.abstract === "string" && m.abstract
                  ? { abstract: m.abstract.slice(0, 280) }
                  : {}),
              };
            }),
          };
        }
        return semantic({
          query: a.query,
          limit: Math.min(a.limit, 30),
          corpus: "rfcs",
          file: a.rfc ? `rfcs/rfc${a.rfc}` : undefined,
          offset: 0,
        });
      },
    },
    get_rfc_section: {
      description:
        "Verbatim published RFC section or outline from the gathered RFC corpus, with obsoleted/updated status guards when present.",
      schema: z.object({
        rfc: RfcNumber,
        section: z.string().default("outline"),
        lines: z.number().int().min(1).max(500).default(200),
      }),
      run: async (a) => {
        const id = `rfcs/rfc${a.rfc}`;
        const doc = await stub("rfcs")
          .get(id)
          .catch(() => null);
        if (doc) {
          const body = renderDocument(doc, { ...a, start: 1 });
          const meta = doc.metadata as
            | { obsoleted_by?: string[]; updated_by?: string[] }
            | undefined;
          const statusNotes: string[] = [];
          if (meta?.obsoleted_by?.length)
            statusNotes.push(`Obsoleted by: ${meta.obsoleted_by.join(", ")}`);
          if (meta?.updated_by?.length)
            statusNotes.push(`Updated by: ${meta.updated_by.join(", ")}`);
          return statusNotes.length ? { ...body, statusNotes } : body;
        }
        // Live fallback to rfc-editor.org if not yet in the rfcs snapshot.
        const url = `https://www.rfc-editor.org/rfc/rfc${a.rfc}.txt`;
        try {
          const res = await sharedFetch(env, url, "text/plain", 86400);
          return {
            ...renderDocument({ id, url, text: res.body }, { ...a, start: 1 }),
            live: true,
            fetchedAt: new Date(res.fetchedAt).toISOString(),
          };
        } catch {
          throw new UserError("Document not in the published snapshot");
        }
      },
    },
    read_ietf_interpretation_norms: {
      description: "Required guidance before asserting consensus or a collective outcome.",
      schema: z.object({}),
      run: async () => skillFiles["ietf-interpreting/SKILL.md"],
    },
    read_ietf_participation_norms: {
      description: "Required guidance before drafting a contribution under a participant's name.",
      schema: z.object({}),
      run: async () => skillFiles["ietf-contributing/SKILL.md"],
    },
    read_skill: {
      description:
        "Read a bundled IETF skill or reference by path (supports start/lines pagination for large files). Lists paths if omitted.",
      schema: z.object({
        path: z.string().max(300).optional(),
        start: z.number().int().min(1).optional(),
        lines: z.number().int().min(1).max(500).optional(),
      }),
      run: async (a) => {
        if (!a.path) return Object.keys(skillFiles).sort();
        const content = Object.hasOwn(skillFiles, a.path)
          ? (skillFiles as Record<string, string>)[a.path]
          : undefined;
        if (content === undefined) throw new UserError("Unknown skill path");
        if (a.start !== undefined || a.lines !== undefined)
          return {
            path: a.path,
            ...windowText(content, a.start ?? 1, a.lines ?? 250),
          };
        if (content.length > 24000)
          return {
            path: a.path,
            ...windowText(content, 1, 250),
            note: "Large skill/reference file; pass start and lines to read subsequent pages.",
          };
        return content;
      },
    },
    gather_status: {
      description:
        "Shared gathering progress, errors and published snapshot. Failure preserves the last good snapshot.",
      schema: corpus,
      run: async (a) => stub(a.corpus).status(),
    },
  };
  defs.search_corpus = {
    description:
      "Semantic passage search using shared Workers AI embeddings and Vectorize (with explicit lexical fallback). Pass either corpus (single corpus) or corpora (array of up to 10 corpora for one score-merged ranking tagged with corpus). Only the latest revision of each draft is vector-indexed and returned by default (include_old_revisions=true searches older revisions lexically); group_by='thread' (default) collapses messages per thread/issue while group_by='file' keeps one hit per document. Use sort='date' for chronological progression.",
    schema: selection.omit({ corpus: true, file: true, offset: true }).extend({
      corpus: Name.optional(),
      corpora: z.array(Name).min(1).max(10).optional(),
      query: text,
      sort: z.enum(["relevance", "date"]).optional(),
      group_by: z.enum(["thread", "file"]).optional(),
      include_old_revisions: z.boolean().optional(),
    }),
    run: async (a) => {
      const { sort, corpora, corpus: singleCorpus, ...rest } = a;
      if (Boolean(singleCorpus) === Boolean(corpora))
        throw new UserError("Provide either corpus or corpora (not both)");
      if (singleCorpus) {
        const result = await semantic({ ...rest, corpus: singleCorpus, offset: 0 });
        if (sort === "date") {
          return {
            ...result,
            items: [...result.items].sort((x, y) => x.date.localeCompare(y.date)),
          };
        }
        return result;
      }
      const list = corpora as string[];
      let vector: number[] | undefined;
      let embedFailed = false;
      let embedTimedOut = false;
      if (env.AI && env.VECTORS && env.EMBEDDINGS === "on") {
        try {
          vector = await embedQuery(env, a.query);
        } catch (err) {
          if (err instanceof EmbedTimeoutError) embedTimedOut = true;
          else embedFailed = true;
        }
      }
      const perCorpus = await Promise.all(
        list.map(async (name) => {
          try {
            const res = await semantic(
              { ...rest, corpus: name, offset: 0 },
              { vector, embedFailed, embedTimedOut },
            );
            return { corpus: name, ok: true as const, res };
          } catch (error) {
            return { corpus: name, ok: false as const, error: publicError(error, operator) };
          }
        }),
      );
      const merged: Array<
        Record<string, unknown> & { corpus: string; score: number; date: string }
      > = [];
      const byCorpus = perCorpus.map((entry) => {
        if (!entry.ok) return { corpus: entry.corpus, error: entry.error };
        for (const item of entry.res.items) {
          merged.push({
            corpus: entry.corpus,
            ...(item as Record<string, unknown>),
            score: Number(item.score ?? 0),
            date: String(item.date ?? ""),
          });
        }
        return {
          corpus: entry.corpus,
          mode: entry.res.mode,
          hits: entry.res.items.length,
          ...("reason" in entry.res && entry.res.reason ? { reason: entry.res.reason } : {}),
        };
      });
      merged.sort((x, y) => (sort === "date" ? x.date.localeCompare(y.date) : y.score - x.score));
      const failed = perCorpus.filter((e) => !e.ok).length;
      const modes = new Set(perCorpus.filter((e) => e.ok).map((e) => e.res.mode));
      return {
        items: merged.slice(0, rest.limit),
        mode:
          modes.size === 1 ? [...modes][0] : modes.has("semantic") ? "mixed" : "lexical_fallback",
        byCorpus,
        ...(failed ? { partial: true, failed } : {}),
        exhaustive: false,
        warning: CONSENSUS_NOTE,
      };
    },
  };
  defs.find_related = {
    description: "Find passages related to a gathered document using its text as a semantic query.",
    schema: corpus.extend({
      id: text,
      limit: z.number().int().min(1).max(30).default(10),
    }),
    run: async (a) => {
      const d = await stub(a.corpus).get(a.id);
      if (!d) throw new UserError("Document not found");
      return semantic(
        { ...a, query: d.text.slice(0, 1200), offset: 0 },
        { passage: true, excludeId: a.id },
      );
    },
  };
  defs.find_replies = {
    description:
      "Walk the reply graph transitively from a message ID, document ID, or thread key and return the full reply sub-thread (or whole thread when passed a thread key or include_thread=true) in chronological order with roles and bodies.",
    schema: selection.extend({
      messageId: text,
      include_thread: z.boolean().optional(),
    }),
    run: async (a) => stub(a.corpus).replies(a.messageId, a),
  };
  defs.tally_positions = {
    description:
      "Return participant messages enriched with structural roles (Chair, Area Director, Editor, Author) and a top-level chairStatements section for human position analysis. Optionally filter by semantic/lexical query, thread, or kind. Never equate attendance or keyword counts with consensus.",
    schema: selection.extend({ query: text.optional() }),
    run: async (a) => {
      const { query, ...rest } = a;
      const page = (
        query
          ? await semantic({ ...rest, query, offset: 0 })
          : await defs.chunks.run({ ...rest, chars: 4000 })
      ) as {
        items?: Array<{
          roles?: string[];
          id: string;
          author: string;
          date: string;
          text: string;
          url: string;
        }>;
        [k: string]: unknown;
      };
      const chairStatements = (page.items ?? []).filter((m) =>
        m.roles?.some((r) => /\bchair\b/i.test(r)),
      );
      return {
        ...(chairStatements.length ? { chairStatements } : {}),
        ...page,
        guidance: grounding,
      };
    },
  };
  defs.which_corpus = {
    description:
      "Route a query to the most relevant gathered corpora using semantic routing embeddings (fast single lookup across all corpora), falling back to lexical search when routing vectors are not yet populated.",
    schema: z.object({ query: text }),
    run: async (a) => {
      const all = await registry.list();
      const known = new Set(all.map((c) => c.name));
      let fallbackReason: string | undefined;
      if (env.AI && env.VECTORS && env.EMBEDDINGS === "on") {
        try {
          const vector = await embedQuery(env, a.query, 5000);
          const matches = await withTimeout(
            env.VECTORS.query(vector, {
              namespace: ROUTER_NAMESPACE,
              topK: 30,
              returnMetadata: "all",
            }),
            Math.max(EMBED_TIMEOUT_MS, 4000),
          );
          const grouped = new Map<
            string,
            {
              corpus: string;
              topScore: number;
              hits: Array<{ kind: string; title: string; score: number }>;
            }
          >();
          for (const m of matches.matches) {
            const name = typeof m.metadata?.corpus === "string" ? m.metadata.corpus : "";
            if (!name || !known.has(name)) continue;
            const hit = {
              kind: String(m.metadata?.kind ?? "topic"),
              title: String(m.metadata?.label ?? name),
              score: Number(m.score.toFixed(4)),
            };
            const cur = grouped.get(name);
            if (!cur) grouped.set(name, { corpus: name, topScore: hit.score, hits: [hit] });
            else if (cur.hits.length < 3) cur.hits.push(hit);
          }
          if (grouped.size > 0) {
            const results = [...grouped.values()]
              .sort((x, y) => y.topScore - x.topScore)
              .slice(0, 15);
            return {
              results,
              mode: "semantic" as const,
              searched: all.length,
              omitted: 0,
            };
          }
          fallbackReason = "router_unindexed";
        } catch (err) {
          fallbackReason =
            err instanceof EmbedTimeoutError ? "embedding_timeout" : "vectorize_failed";
        }
      } else {
        fallbackReason = "disabled";
      }
      const targets = all.slice(0, 100);
      const results: Array<
        | {
            corpus: string;
            topScore: number;
            hits: Array<{ id: string; kind: string; title: string; date: string; score: number }>;
          }
        | { corpus: string; error: string }
      > = [];
      for (let i = 0; i < targets.length; i += 20) {
        const batch = await Promise.all(
          targets.slice(i, i + 20).map(async (c) => {
            try {
              const res = await stub(c.name).search(a.query, { limit: 3 }, 0);
              return {
                corpus: c.name,
                topScore: res.items[0]?.score ?? 0,
                hits: res.items.map(({ id, kind, title, date, score }) => ({
                  id,
                  kind,
                  title,
                  date,
                  score,
                })),
              };
            } catch (error) {
              return { corpus: c.name, error: publicError(error, operator) };
            }
          }),
        );
        results.push(...batch);
      }
      results.sort(
        (x, y) =>
          ("topScore" in y ? (y.topScore ?? 0) : -1) - ("topScore" in x ? (x.topScore ?? 0) : -1),
      );
      const failed = results.filter((r) => "error" in r).length;
      const nonEmpty = results.filter((r) => "error" in r || r.hits.length > 0);
      return {
        results: nonEmpty.length ? nonEmpty.slice(0, 20) : results.slice(0, 20),
        mode: "lexical_fallback" as const,
        reason: fallbackReason,
        searched: targets.length,
        omitted: Math.max(0, all.length - targets.length),
        ...(failed ? { partial: true, failed } : {}),
      };
    },
  };
  defs.list_topics = {
    description:
      "Topic clusters for a corpus: spherical k-means over thread and issue embeddings (or the seed snapshot's topic map), labelled by distinguishing title terms. Use read_file_section on a topic id for the full member list. Clusters group related discussion; they are not decisions or positions.",
    schema: corpus.extend({
      limit: z.number().int().min(1).max(200).default(50),
      offset: z.number().int().min(0).max(100000).default(0),
    }),
    run: async (a) => {
      const page = await stub(a.corpus).query({ ...a, kind: "topics" }, 0);
      return {
        ...page,
        items: page.items.map(({ id, title, date, metadata }) => {
          const members = Array.isArray(metadata.members)
            ? metadata.members
            : Array.isArray(metadata.exemplars)
              ? metadata.exemplars
              : [];
          return {
            id,
            title,
            date,
            size: metadata.size ?? null,
            terms: metadata.terms ?? [],
            sampleMembers: members.slice(0, 5),
            method: metadata.method ?? null,
          };
        }),
      };
    },
  };
  defs.find_person = {
    description:
      "Find consolidated people by name, email, GitHub login, or structural role (Chair, Area Director, Editor, Author). Supports both gathered people records and seeded digests/people.md. Pass a people/... id as the person filter on other tools.",
    schema: corpus.extend({
      query: z.string().min(2).max(200).optional(),
      role: z.string().min(1).max(60).optional(),
      limit: z.number().int().min(1).max(50).default(10),
    }),
    run: async (a) => {
      if (!a.query && !a.role) throw new UserError("Provide query and/or role to search people.");
      return stub(a.corpus).people({
        contains: a.query,
        role: a.role,
        limit: a.limit,
      });
    },
  };
  defs.summarize = {
    description: `Machine-generated summary (${SUMMARY_MODEL}) of one record and everything threaded under it: a mail thread, or an issue/PR with its comments. Shared and cached per content. Cite the numbered sources, not the summary; it never establishes consensus.`,
    schema: corpus.extend({ id: text }),
    openWorld: true,
    run: async (a) => {
      if (!env.AI) throw new UserError("Summaries need the Workers AI binding");
      const c = stub(a.corpus);
      const root = await c.get(a.id);
      const thread = root?.thread || a.id;
      const RECORD_CAP = 2000;
      const BUDGET = 28000;
      const PAGE_SIZE = 50;
      const seen = new Set<string>();
      const collected: {
        id: string;
        date: string;
        author: string;
        title: string;
        text: string;
        url: string;
        partial: boolean;
      }[] = [];
      if (root) {
        seen.add(root.id);
        collected.push({
          id: root.id,
          date: root.date,
          author: root.author,
          title: root.title,
          text: root.text.slice(0, RECORD_CAP),
          url: root.url,
          partial: root.text.length > RECORD_CAP,
        });
      }
      let offset = 0;
      let morePages = false;
      const MAX_RECORDS = 150;
      while (collected.length < MAX_RECORDS) {
        const page = await c.query({ thread, limit: PAGE_SIZE, offset }, RECORD_CAP);
        for (const d of page.items) {
          if (seen.has(d.id)) continue;
          seen.add(d.id);
          collected.push({
            id: d.id,
            date: d.date,
            author: d.author,
            title: d.title,
            text: d.text,
            url: d.url,
            partial: Boolean((d as { partial?: boolean }).partial),
          });
        }
        if (page.nextOffset === null) break;
        if (collected.length >= MAX_RECORDS) {
          morePages = true;
          break;
        }
        offset = page.nextOffset;
      }
      const records = collected.sort((x, y) => x.date.localeCompare(y.date));
      if (!records.length) throw new UserError("Record not found");
      const formatted = records.map((d, i) => ({
        i,
        d,
        part: `[${i + 1}] ${d.date} ${d.author}\n${d.title}\n${d.text}\n\n`,
      }));
      const totalChars = formatted.reduce((n, f) => n + f.part.length, 0);
      let picked: typeof formatted;
      if (totalChars <= BUDGET) {
        picked = formatted;
      } else {
        // For long threads, keep opening context (~60%) plus most recent messages (~40%).
        const headBudget = Math.floor(BUDGET * 0.6);
        const head: typeof formatted = [];
        let used = 0;
        for (const f of formatted) {
          if (used + f.part.length > headBudget && head.length > 0) break;
          head.push(f);
          used += f.part.length;
        }
        const tail: typeof formatted = [];
        let tailUsed = 0;
        const tailBudget = BUDGET - used - 64;
        for (let idx = formatted.length - 1; idx >= head.length; idx--) {
          const f = formatted[idx];
          if (tailUsed + f.part.length > tailBudget) break;
          tail.push(f);
          tailUsed += f.part.length;
        }
        tail.reverse();
        picked = [...head, ...tail];
      }
      let transcript = "";
      let recordTruncated = false;
      const sources = [];
      let prevIdx = -1;
      for (const { i, d, part } of picked) {
        if (prevIdx >= 0 && i > prevIdx + 1)
          transcript += `[... ${i - prevIdx - 1} middle messages omitted ...]\n\n`;
        prevIdx = i;
        transcript += part;
        if (d.partial) recordTruncated = true;
        sources.push({ n: i + 1, id: d.id, url: d.url, date: d.date });
      }
      const partial = morePages || recordTruncated || sources.length < records.length;
      const key = await hash(`${SUMMARY_MODEL}\n${partial ? 1 : 0}\n${transcript}`);
      const cached = await c.summary(key);
      const caution =
        "Generated text; verify each claim against the cited records before relying on it.";
      if (cached)
        return {
          summary: cached.summary,
          model: cached.model,
          cached: true,
          sources,
          caution,
          partial: Boolean(cached.partial || partial),
        };
      const daily = Number(env.DAILY_SUMMARIES ?? "200");
      if (
        !Number.isSafeInteger(daily) ||
        daily < 1 ||
        !(await registry.reserveExecution(daily, "summary"))
      )
        throw new UserError("Daily shared summary budget reached");
      const output = (await env.AI.run(
        SUMMARY_MODEL as keyof AiModels,
        {
          messages: [
            { role: "system", content: SUMMARY_PROMPT },
            { role: "user", content: transcript },
          ],
          max_tokens: 500,
        } as never,
      )) as {
        response?: string;
        choices?: { message?: { content?: string } }[];
      };
      const summary = (output.response ?? output.choices?.[0]?.message?.content ?? "").trim();
      if (!summary) throw new UserError("Model returned no summary");
      await c.saveSummary(key, SUMMARY_MODEL, summary, partial);
      return {
        summary,
        model: SUMMARY_MODEL,
        cached: false,
        sources,
        caution,
        partial,
      };
    },
  };
  defs.start_gather = {
    description: operator
      ? "Operator shared gather. Duplicate requests join the active job."
      : "Gather a chartered IETF/IRTF group or public IETF mailing list that is missing or more than an hour old, e.g. {name:'httpbis'}, {name:'ai-in-standards'}, or {name:'ietf-announce'}. New corpora and weekly full rebuilds share a daily budget; existing corpora refresh incrementally at most once per hour. Covered groups bootstrap from verified prebuilt snapshots within minutes. Poll gather_status.",
    schema: operator ? CorpusConfig : z.object({ name: Name }),
    readOnly: false,
    openWorld: true,
    run: async (a) => {
      const target = stub(a.name);
      let publicBudget: number | undefined;
      if (!operator) {
        if (["rfcs", "groups"].includes(a.name))
          throw new UserError("The RFC series and groups mirrors are operator-managed");
        // Public callers cannot rewrite a corpus the operator configured.
        const known = (await registry.list()).find((c) => c.name === a.name);
        if (known) {
          a = known.config;
        } else {
          // Verify the requested name is a real IETF/IRTF group or archived mailing list before allocating storage.
          const check = await live(api("group/group", { acronym: a.name }));
          if (check.items.length) {
            a = { name: a.name, group: a.name };
          } else {
            let isList = false;
            try {
              const res = await sharedFetch(
                env,
                `https://mailarchive.ietf.org/api/v1/stats/msg_counts/?list=${encodeURIComponent(a.name)}`,
                "application/json",
                300,
              );
              const data = JSON.parse(res.body) as {
                msg_counts?: Record<string, number>;
              };
              isList = Object.hasOwn(data.msg_counts ?? {}, a.name);
            } catch (err) {
              if (!/\breturned 404\b/.test(String(err))) throw err;
            }
            if (!isList)
              throw new UserError(
                `Unknown IETF/IRTF group or mailing list "${a.name}". Custom corpora require operator authorization.`,
              );
            a = { name: a.name, lists: [a.name] };
          }
        }
        publicBudget = Number(env.DAILY_GATHERS ?? "20");
      }
      // Reuse check and quota reservation happen atomically inside target.start()'s writer mutex.
      const job = await target.start(a, publicBudget !== undefined ? { publicBudget } : undefined);
      if (!("reused" in job) && !("joined" in job)) await registry.register(a);
      return job;
    },
  };
  if (operator) {
    defs.stop_gather = {
      description: "Cancel a shared gather; preserve the published snapshot.",
      schema: corpus,
      readOnly: false,
      run: async (a) => stub(a.corpus).stop(),
    };
    defs.index_corpus = {
      description:
        "Kick background vector indexing for one published corpus (or all registered corpora if omitted).",
      schema: z.object({ corpus: Name.optional() }),
      readOnly: false,
      run: async (a) => {
        if (!env.VECTORS || !env.AI || env.EMBEDDINGS !== "on")
          throw new UserError("Vector indexing is not enabled");
        const targets = a.corpus ? [a.corpus] : (await registry.list()).map((c) => c.name);
        return {
          results: await Promise.all(
            targets.map(async (name) => ({
              corpus: name,
              kicked: await stub(name).kickIndex(),
            })),
          ),
        };
      },
    };
  }
  for (const def of Object.values(defs))
    if (def.schema instanceof z.ZodObject) def.schema = def.schema.strict();
  Object.defineProperty(defs, OPERATOR_SCOPE, { value: operator });
  return defs;
}

const OPERATOR_SCOPE = Symbol("operator");
const TOOL_CACHE_TTL = 300;
const EDGE_CACHE_TOOLS = new Set([
  "overview",
  "chunks",
  "count",
  "read_file_section",
  "grep_corpus",
  "read_digest",
  "list_labels",
  "read_minutes",
  "find_efforts",
  "search_rfcs",
  "get_rfc_section",
  "search_corpus",
  "find_related",
  "find_replies",
  "tally_positions",
  "which_corpus",
  "list_topics",
  "find_person",
]);

function stableJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => a.localeCompare(b));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableJson(v)}`).join(",")}}`;
}

function isCacheableResult(value: unknown): boolean {
  if (!value || typeof value !== "object") return true;
  if (Array.isArray(value)) return value.every(isCacheableResult);
  const v = value as Record<string, unknown>;
  if ("error" in v || "reason" in v) return false;
  if (Array.isArray(v.coverage) && !v.version) return false;
  if (v.partial === true && ("results" in v || "failed" in v)) return false;
  for (const field of Object.values(v)) {
    if (Array.isArray(field) && field.some((item) => !isCacheableResult(item))) return false;
  }
  return true;
}

// Back-compat shim for tool names referenced inside vendored skills/ that cannot be edited here.
function resolveAlias(method: string, args: unknown): [string, unknown] {
  const obj = args && typeof args === "object" ? (args as Record<string, unknown>) : {};
  if (method === "search_rfc_text") return ["search_rfcs", { ...obj, mode: "text" }];
  if (method === "search_rfc_index") return ["search_rfcs", { ...obj, mode: "index" }];
  if (method === "list_files") return ["read_digest", obj];
  if (method === "get_issue") {
    const { number, id, ...rest } = obj;
    return [
      "read_file_section",
      { ...rest, id: id ?? (number !== undefined ? String(number) : "") },
    ];
  }
  return [method, args];
}

export async function invoke(defs: Record<string, Definition>, method: string, args: unknown) {
  [method, args] = resolveAlias(method, args);
  const definition = Object.hasOwn(defs, method) ? defs[method] : undefined;
  if (!definition) throw new Error("Unknown or unauthorized operation");
  const parsedRes = definition.schema.safeParse(args);
  if (!parsedRes.success) throw new UserError(publicError(parsedRes.error, false));
  const parsed = parsedRes.data;
  const scope = (defs as Record<symbol, unknown>)[OPERATOR_SCOPE] ? "op" : "pub";
  const edge =
    EDGE_CACHE_TOOLS.has(method) && typeof caches !== "undefined"
      ? (caches as unknown as { default?: Cache }).default
      : undefined;
  let cacheReq: Request | undefined;
  if (edge) {
    try {
      const digest = await hash(`${scope}:${method}:${stableJson(parsed)}`);
      cacheReq = new Request(`https://edge-cache.ietf-mcp.internal/tool/v1/${digest}`, {
        method: "GET",
      });
      const hit = await edge.match(cacheReq);
      if (hit) return await hit.json();
    } catch {
      // Edge cache is best-effort; fall through to live execution.
    }
  }
  const out = await definition.run(parsed);
  if (edge && cacheReq && isCacheableResult(out)) {
    try {
      await edge.put(
        cacheReq,
        new Response(JSON.stringify(out ?? null), {
          status: 200,
          headers: {
            "Cache-Control": `public, max-age=${TOOL_CACHE_TTL}`,
            "Content-Type": "application/json",
          },
        }),
      );
    } catch {
      // Best-effort edge cache write.
    }
  }
  return out;
}
export function discover(defs: Record<string, Definition>, query = "") {
  const tokens = query
    .toLowerCase()
    .split(/[\s_]+/)
    .filter(Boolean);
  const scored = Object.entries(defs).map(([name, d]) => {
    const hay = `${name.replace(/_/g, " ")} ${d.description}`.toLowerCase();
    const hits = tokens.filter((t) => hay.includes(t)).length;
    return { name, d, hits };
  });
  const allMatch = scored.filter((x) => x.hits === tokens.length);
  const matched =
    allMatch.length || tokens.length <= 1
      ? allMatch
      : scored.filter((x) => x.hits > 0).sort((a, b) => b.hits - a.hits);
  return matched.map(({ name, d }) => ({
    name,
    description: d.description,
    ...(query ? { inputSchema: z.toJSONSchema(d.schema) } : {}),
  }));
}
