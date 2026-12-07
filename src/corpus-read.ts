import { RE2JS } from "re2js";
import { windowText, type Filters, type Json } from "./domain";
import {
  isAutomatedIdentity,
  mailAddress,
  parseSeedPeopleDigest,
  roleLabel,
  roleTagsFromText,
  type SeedPerson,
} from "./people";
import { slug } from "./sources";

export type Stored = {
  id: string;
  kind: string;
  title: string;
  text: string;
  url: string;
  date: string;
  author: string;
  thread: string;
  replyTo: string;
  state: string;
  labels: string;
  metadata: string;
  hash: string;
  version: string;
};

export type RoleIndex = {
  version: string;
  leadership: {
    name: string;
    role: string;
    email?: string;
    affiliation?: string;
    personId?: string;
  }[];
  seedPeople: SeedPerson[];
  byKey: Map<string, { roles: string[]; affiliation?: string }>;
  exactAuthors: { author: string; roles: string[] }[];
  hasMetadataRole: boolean;
  supersededDrafts: Set<string>;
  latestDraftIds: string[];
  latestDraftByStem: Map<string, string>;
};

export type ChunkHit = {
  id: string;
  hash: string;
  score: number;
  startLine: number;
  endLine: number;
};
export type VectorIdHit = {
  vid: string;
  score: number;
};

export const MAX_OFFSET = 100_000;

export const unpack = (
  row: Stored,
): Omit<Stored, "labels" | "metadata"> & {
  labels: string[];
  metadata: { [key: string]: Json };
} => ({
  ...row,
  labels: JSON.parse(row.labels),
  metadata: JSON.parse(row.metadata),
});

export function where(filters: Filters, prefix = "") {
  const clauses: string[] = [],
    bindings: (string | number)[] = [];
  for (const key of ["kind", "state", "replyTo", "thread"] as const)
    if (filters[key]) {
      clauses.push(`${prefix}${key}=?`);
      bindings.push(filters[key]);
    }
  for (const [key, column] of [
    ["author", "author"],
    ["contains", "text"],
  ] as const)
    if (filters[key]) {
      clauses.push(`instr(lower(${prefix}${column}),lower(?))>0`);
      bindings.push(filters[key]);
    }
  if (filters.file) {
    clauses.push(`${prefix}id GLOB ?`);
    bindings.push(filters.file);
  }
  if (filters.since) {
    clauses.push(`${prefix}date>=?`);
    bindings.push(filters.since);
  }
  if (filters.until) {
    clauses.push(`${prefix}date<=?`);
    bindings.push(filters.until.slice(0, 10) + "T23:59:59.999Z");
  }
  if (filters.person) {
    // A person record lists every author alias it consolidates.
    clauses.push(
      `${prefix}author IN (SELECT a.value FROM documents p, json_each(p.metadata,'$.aliases') a WHERE p.id=? AND p.version=${prefix || "documents."}version)`,
    );
    bindings.push(filters.person);
  }
  if (filters.label) {
    clauses.push(`EXISTS (SELECT 1 FROM json_each(${prefix}labels) WHERE value=?)`);
    bindings.push(filters.label);
  }
  return {
    sql: clauses.length ? " AND " + clauses.join(" AND ") : "",
    bindings,
  };
}

const SEARCH_STOP_WORDS = new Set([
  "a",
  "about",
  "after",
  "all",
  "also",
  "an",
  "and",
  "any",
  "are",
  "as",
  "at",
  "be",
  "because",
  "been",
  "before",
  "being",
  "between",
  "both",
  "but",
  "by",
  "can",
  "could",
  "did",
  "do",
  "does",
  "each",
  "few",
  "for",
  "from",
  "had",
  "has",
  "have",
  "how",
  "if",
  "in",
  "into",
  "is",
  "it",
  "its",
  "just",
  "like",
  "many",
  "may",
  "might",
  "more",
  "most",
  "much",
  "must",
  "no",
  "not",
  "now",
  "of",
  "on",
  "only",
  "or",
  "other",
  "our",
  "out",
  "over",
  "own",
  "same",
  "shall",
  "should",
  "so",
  "some",
  "such",
  "than",
  "that",
  "the",
  "their",
  "them",
  "then",
  "there",
  "these",
  "they",
  "this",
  "those",
  "through",
  "to",
  "under",
  "until",
  "up",
  "use",
  "used",
  "using",
  "versus",
  "very",
  "vs",
  "was",
  "we",
  "were",
  "what",
  "when",
  "where",
  "which",
  "while",
  "who",
  "why",
  "will",
  "with",
  "would",
  "you",
  "your",
]);

function searchGroupKey(
  row: { id: string; kind: string; thread?: string },
  filters: Filters,
): string {
  if (filters.group_by === "file") return row.id;
  if (!filters.file && row.kind === "drafts") return row.id.replace(/-\d{2}$/, "");
  if (
    !filters.thread &&
    !filters.file &&
    (row.kind === "threads" || row.kind === "issues" || row.kind === "pulls")
  )
    return (row.thread || row.id).replace(/\/details$/, "");
  return row.id;
}

function continuation(hasMore: boolean, next: number) {
  if (!hasMore) return { nextOffset: null as number | null };
  if (next > MAX_OFFSET)
    return {
      nextOffset: null as number | null,
      truncated: true,
      reason: `Pagination limit (offset ${MAX_OFFSET}) reached; narrow results with since, until, kind, author, person, thread, state, or label.`,
    };
  return { nextOffset: next as number | null };
}

export function buildRoleIndex(sql: SqlStorage, version: string): RoleIndex {
  const byKey = new Map<string, { roles: string[]; affiliation?: string }>();
  const addKey = (raw: string | undefined, roles: string[], affiliation?: string) => {
    const k = raw?.trim().toLowerCase();
    if (!k || (!roles.length && !affiliation)) return;
    const cur = byKey.get(k);
    if (cur) {
      cur.roles = [...new Set([...cur.roles, ...roles])];
      if (!cur.affiliation && affiliation) cur.affiliation = affiliation;
    } else {
      byKey.set(k, { roles: [...new Set(roles)], ...(affiliation ? { affiliation } : {}) });
    }
  };
  const leadership: {
    name: string;
    role: string;
    email?: string;
    affiliation?: string;
    personId?: string;
  }[] = [];
  const seenLeadership = new Set<string>();
  let seedPeople: SeedPerson[] = [];

  const seedDigest = sql
    .exec<{ text: string }>(
      "SELECT text FROM documents WHERE version=? AND id='digests/people' LIMIT 1",
      version,
    )
    .toArray()[0];
  if (seedDigest) {
    const parsed = parseSeedPeopleDigest(seedDigest.text);
    seedPeople = parsed.people;
    for (const l of parsed.leadership) {
      const lk = `${l.role}:${l.name.toLowerCase()}`;
      if (!seenLeadership.has(lk)) {
        seenLeadership.add(lk);
        leadership.push(l);
      }
    }
    for (const p of parsed.people) {
      addKey(p.name, p.roles, p.affiliation);
      if (p.email) addKey(p.email, p.roles, p.affiliation);
    }
  }

  const dtRolesByPerson = new Map<string, string[]>();
  const dtRolesByEmail = new Map<string, string[]>();
  const dtAffByPerson = new Map<string, string>();
  const dtAffByEmail = new Map<string, string>();
  const dtRawLeadership: { role: string; personId: string; email: string }[] = [];
  for (const row of sql
    .exec<{ metadata: string }>(
      "SELECT metadata FROM documents WHERE version=? AND kind='roles'",
      version,
    )
    .toArray()) {
    const m = JSON.parse(row.metadata) as { name?: string; person?: string; email?: string };
    const role = m.name ? roleLabel(slug(m.name)) : "";
    if (!role) continue;
    const pid = m.person ? slug(m.person) : "";
    const email = m.email ? slug(m.email).toLowerCase() : "";
    if (pid) dtRolesByPerson.set(pid, [...new Set([...(dtRolesByPerson.get(pid) ?? []), role])]);
    if (email) {
      dtRolesByEmail.set(email, [...new Set([...(dtRolesByEmail.get(email) ?? []), role])]);
      addKey(email, [role]);
    }
    if (["Chair", "Area Director", "Secretary"].includes(role))
      dtRawLeadership.push({ role, personId: pid, email });
  }
  for (const row of sql
    .exec<{ metadata: string }>(
      "SELECT metadata FROM documents WHERE version=? AND kind='draft-authors'",
      version,
    )
    .toArray()) {
    const m = JSON.parse(row.metadata) as {
      person?: string;
      email?: string;
      affiliation?: string;
    };
    const pid = m.person ? slug(m.person) : "";
    const email = m.email ? slug(m.email).toLowerCase() : "";
    const aff = typeof m.affiliation === "string" ? m.affiliation.trim() : "";
    if (pid) {
      dtRolesByPerson.set(pid, [...new Set([...(dtRolesByPerson.get(pid) ?? []), "Author"])]);
      if (aff && !dtAffByPerson.has(pid)) dtAffByPerson.set(pid, aff);
    }
    if (email) {
      dtRolesByEmail.set(email, [...new Set([...(dtRolesByEmail.get(email) ?? []), "Author"])]);
      if (aff && !dtAffByEmail.has(email)) dtAffByEmail.set(email, aff);
      addKey(email, ["Author"], aff || undefined);
    }
  }
  const nameByPersonId = new Map<string, string>();
  const nameByEmail = new Map<string, string>();
  for (const row of sql
    .exec<{ title: string; metadata: string }>(
      "SELECT title, metadata FROM documents WHERE version=? AND kind='people'",
      version,
    )
    .toArray()) {
    const m = JSON.parse(row.metadata) as {
      personId?: string | null;
      aliases?: string[];
      emails?: string[];
      github?: string[];
      roles?: string[];
    };
    if (m.personId) nameByPersonId.set(m.personId, row.title);
    for (const e of m.emails ?? []) nameByEmail.set(e.toLowerCase(), row.title);
    const roles = new Set<string>(m.roles ?? []);
    let aff: string | undefined;
    if (m.personId) {
      for (const r of dtRolesByPerson.get(m.personId) ?? []) roles.add(r);
      aff = dtAffByPerson.get(m.personId);
    }
    for (const e of m.emails ?? []) {
      const el = e.toLowerCase();
      for (const r of dtRolesByEmail.get(el) ?? []) roles.add(r);
      if (!aff) aff = dtAffByEmail.get(el);
    }
    const list = [...roles];
    if (!list.length && !aff) continue;
    addKey(row.title, list, aff);
    for (const a of m.aliases ?? []) addKey(a, list, aff);
    for (const e of m.emails ?? []) addKey(e, list, aff);
    for (const g of m.github ?? []) addKey(g, list, aff);
  }
  for (const entry of dtRawLeadership) {
    const name =
      (entry.personId && nameByPersonId.get(entry.personId)) ||
      (entry.email && nameByEmail.get(entry.email)) ||
      entry.email ||
      entry.personId;
    if (!name) continue;
    const lk = `${entry.role}:${name.toLowerCase()}`;
    if (!seenLeadership.has(lk)) {
      seenLeadership.add(lk);
      leadership.push({
        name,
        role: entry.role,
        ...(entry.email ? { email: entry.email } : {}),
        ...(entry.personId ? { personId: entry.personId } : {}),
      });
    }
  }

  // Pre-resolve exact document author strings once per snapshot so role filters hit by_author index.
  const exactAuthors: { author: string; roles: string[] }[] = [];
  if (byKey.size > 0) {
    for (const { author } of sql
      .exec<{ author: string }>(
        "SELECT DISTINCT author FROM documents WHERE version=? AND author!=''",
        version,
      )
      .toArray()) {
      const found = new Set<string>();
      const checkAuthor = (k: string | undefined) => {
        if (!k) return;
        const hit = byKey.get(k.trim().toLowerCase());
        if (hit) for (const r of hit.roles) found.add(r);
      };
      checkAuthor(author);
      checkAuthor(mailAddress(author));
      checkAuthor(
        author
          .replace(/<[^>]*>\s*$/, "")
          .replace(/\s+via\s+.*$/i, "")
          .replace(/["']/g, "")
          .trim(),
      );
      if (found.size) exactAuthors.push({ author, roles: [...found] });
    }
  }
  const hasMetadataRole =
    sql
      .exec(
        `SELECT 1 FROM documents WHERE version=? AND kind IN ('threads','issues','pulls','people') AND (instr(metadata, '"role":')>0 OR instr(metadata, '"roles":')>0) LIMIT 1`,
        version,
      )
      .toArray().length > 0;

  const latestByStem = new Map<string, { rev: number; id: string }>();
  const draftRevs: { id: string; stem: string; rev: number }[] = [];
  for (const { id } of sql
    .exec<{ id: string }>("SELECT id FROM documents WHERE version=? AND kind='drafts'", version)
    .toArray()) {
    const m = /^(.*)-(\d{2})$/.exec(id);
    if (!m) continue;
    const stem = m[1];
    const rev = Number(m[2]);
    draftRevs.push({ id, stem, rev });
    const cur = latestByStem.get(stem);
    if (!cur || rev > cur.rev) latestByStem.set(stem, { rev, id });
  }
  const supersededDrafts = new Set<string>();
  const latestDraftIds: string[] = [];
  const latestDraftByStem = new Map<string, string>();
  for (const [stem, entry] of latestByStem) latestDraftByStem.set(stem, entry.id);
  for (const { id } of sql
    .exec<{ id: string }>("SELECT id FROM documents WHERE version=? AND kind='drafts'", version)
    .toArray()) {
    const m = /^(.*)-(\d{2})$/.exec(id);
    if (!m) {
      latestDraftIds.push(id);
      continue;
    }
    const latest = latestByStem.get(m[1]);
    if (latest && Number(m[2]) < latest.rev) supersededDrafts.add(id);
    else latestDraftIds.push(id);
  }

  return {
    version,
    leadership,
    seedPeople,
    byKey,
    exactAuthors,
    hasMetadataRole,
    supersededDrafts,
    latestDraftIds,
    latestDraftByStem,
  };
}

export function lookupRoles(idx: RoleIndex, author: string, metadata?: Record<string, unknown>) {
  const roles = new Set<string>();
  let affiliation: string | undefined;
  if (Array.isArray(metadata?.roles))
    for (const r of metadata.roles) if (typeof r === "string") roles.add(r);
  if (typeof metadata?.role === "string" && metadata.role)
    for (const r of roleTagsFromText(metadata.role)) roles.add(r);
  const check = (k: string | undefined) => {
    if (!k) return;
    const hit = idx.byKey.get(k.trim().toLowerCase());
    if (!hit) return;
    for (const r of hit.roles) roles.add(r);
    if (!affiliation && hit.affiliation) affiliation = hit.affiliation;
  };
  if (author) {
    check(author);
    check(mailAddress(author));
    check(
      author
        .replace(/<[^>]*>\s*$/, "")
        .replace(/\s+via\s+.*$/i, "")
        .replace(/["']/g, "")
        .trim(),
    );
  }
  return { roles: [...roles], affiliation };
}

export function attachRoles<
  T extends { kind: string; author?: string; title?: string; metadata?: Record<string, unknown> },
>(idx: RoleIndex, item: T): T & { roles?: string[]; affiliation?: string } {
  if (!["threads", "issues", "pulls", "people"].includes(item.kind)) return item;
  const key = item.kind === "people" ? (item.title ?? "") : (item.author ?? "");
  const { roles, affiliation } = lookupRoles(idx, key, item.metadata);
  return {
    ...item,
    ...(roles.length ? { roles } : {}),
    ...(affiliation ? { affiliation } : {}),
  };
}

export function whereWithRole(idx: RoleIndex, filters: Filters, prefix = "") {
  const base = where(filters, prefix);
  if (!filters.role) return base;
  const needle = filters.role.trim().toLowerCase();
  const authors = idx.exactAuthors
    .filter((a) => a.roles.some((r) => r.toLowerCase().includes(needle)))
    .map((a) => a.author)
    .slice(0, 200);
  const titleKeys: string[] = [];
  for (const [k, v] of idx.byKey) {
    if (v.roles.some((r) => r.toLowerCase().includes(needle))) titleKeys.push(k);
  }
  const keys = titleKeys.slice(0, 200);
  const parts: string[] = [];
  const bindings: (string | number)[] = [...base.bindings];
  if (authors.length) {
    parts.push(`${prefix}author IN (${authors.map(() => "?").join(",")})`);
    bindings.push(...authors);
  }
  if (keys.length) {
    parts.push(
      `(${prefix}kind='people' AND lower(${prefix}title) IN (${keys.map(() => "?").join(",")}))`,
    );
    bindings.push(...keys);
  }
  if (idx.hasMetadataRole) {
    parts.push(`instr(lower(coalesce(json_extract(${prefix}metadata,'$.role'),'')), ?)>0`);
    bindings.push(needle);
    parts.push(
      `(json_type(${prefix}metadata,'$.roles')='array' AND EXISTS (SELECT 1 FROM json_each(${prefix}metadata,'$.roles') WHERE instr(lower(value), ?)>0))`,
    );
    bindings.push(needle);
  }
  parts.push(
    `(${prefix}labels != '[]' AND EXISTS (SELECT 1 FROM json_each(${prefix}labels) WHERE instr(lower(value), ?)>0))`,
  );
  bindings.push(needle);
  return {
    sql: `${base.sql} AND (${parts.join(" OR ")})`,
    bindings,
  };
}

export function queryDocs(
  sql: SqlStorage,
  version: string,
  idx: RoleIndex,
  filters: Filters = {},
  chars?: number,
) {
  const clause = whereWithRole(idx, filters);
  const hideSuperseded =
    filters.include_old_revisions === false && !filters.file && idx.supersededDrafts.size > 0;
  let supSql = "";
  let supIds: string[] = [];
  if (hideSuperseded) {
    if (filters.kind === "drafts" && idx.latestDraftIds.length <= 500) {
      supIds = idx.latestDraftIds;
      supSql = supIds.length ? ` AND id IN (${supIds.map(() => "?").join(",")})` : " AND 0";
    } else if (idx.supersededDrafts.size <= 500) {
      supIds = [...idx.supersededDrafts];
      supSql = ` AND id NOT IN (${supIds.map(() => "?").join(",")})`;
    }
  }
  const extraBindings = [...clause.bindings, ...supIds];
  const limit = Math.max(1, Math.min(200, filters.limit ?? 50));
  const offset = Math.max(0, Math.min(MAX_OFFSET, filters.offset ?? 0));
  const order = filters.sort === "recent" ? "date DESC, id DESC" : "date, id";
  if (chars !== undefined) {
    const cap = Math.max(0, Math.min(20_000, Math.floor(chars)));
    const textExpr =
      cap === 0
        ? "'' text, (length(text) > 0) partial"
        : "substr(text, 1, ?) text, (length(text) > ?) partial";
    const rows = sql
      .exec<Stored & { partial: number }>(
        `SELECT version,id,kind,title,${textExpr},url,date,author,thread,replyTo,state,labels,metadata,hash
         FROM documents WHERE version=?${clause.sql}${supSql} ORDER BY ${order} LIMIT ? OFFSET ?`,
        ...(cap === 0 ? [] : [cap, cap]),
        version,
        ...extraBindings,
        limit + 1,
        offset,
      )
      .toArray();
    return {
      items: rows
        .slice(0, limit)
        .map((row) => attachRoles(idx, { ...unpack(row), partial: Boolean(row.partial) })),
      ...continuation(rows.length > limit, offset + limit),
      version,
    };
  }
  const rows = sql
    .exec<Stored>(
      `SELECT * FROM documents WHERE version=?${clause.sql}${supSql} ORDER BY ${order} LIMIT ? OFFSET ?`,
      version,
      ...extraBindings,
      limit + 1,
      offset,
    )
    .toArray();
  return {
    items: rows.slice(0, limit).map((row) => attachRoles(idx, unpack(row))),
    ...continuation(rows.length > limit, offset + limit),
    version,
  };
}

export function grepDocs(
  sql: SqlStorage,
  version: string,
  idx: RoleIndex,
  pattern: string,
  filters: Filters = {},
) {
  const base = whereWithRole(idx, { ...filters, contains: undefined });
  const scanned = sql
    .exec<{ n: number }>(
      `SELECT count(*) n FROM documents WHERE version=?${base.sql}`,
      version,
      ...base.bindings,
    )
    .one().n;
  const limit = Math.max(1, Math.min(200, filters.limit ?? 50));
  const offset = Math.max(0, Math.min(MAX_OFFSET, filters.offset ?? 0));
  const needle = pattern.toLowerCase();
  const ascii = needle.length > 0 && [...needle].every((ch) => ch.charCodeAt(0) < 128);
  const rawLike = ascii ? `%${needle.replace(/[\\%_]/g, "\\$&")}%` : undefined;
  const likeExpr = rawLike && rawLike.length <= 48 ? rawLike : undefined;
  const preSql = likeExpr ? " AND text LIKE ? ESCAPE '\\'" : "";
  const preBind = likeExpr ? [likeExpr] : [];
  const rows = sql
    .exec<{
      id: string;
      kind: string;
      url: string;
      title: string;
      date: string;
      author: string;
      metadata: string;
      excerpt: string;
      hits: number;
    }>(
      `SELECT id, kind, url, title, date, author, metadata, substr(text, max(1, pos - 120), ?) excerpt, count(*) OVER() hits
       FROM (
         SELECT id, kind, url, title, date, author, metadata, text, instr(lower(text), ?) pos
         FROM documents
         WHERE version=?${base.sql}${preSql}
       )
       WHERE pos > 0
       ORDER BY date, id
       LIMIT ? OFFSET ?`,
      needle.length + 240,
      needle,
      version,
      ...base.bindings,
      ...preBind,
      limit + 1,
      offset,
    )
    .toArray();
  const matches =
    rows.length > 0
      ? rows[0].hits
      : offset === 0
        ? 0
        : sql
            .exec<{ n: number }>(
              `SELECT count(*) n FROM documents WHERE version=?${base.sql}${preSql} AND instr(lower(text), ?)>0`,
              version,
              ...base.bindings,
              ...preBind,
              needle,
            )
            .one().n;
  return {
    scanned,
    matches,
    version,
    ...continuation(rows.length > limit, offset + limit),
    items: rows.slice(0, limit).map(({ id, kind, url, title, date, author, metadata, excerpt }) => {
      const meta = metadata ? (JSON.parse(metadata) as Record<string, unknown>) : undefined;
      const { roles, affiliation } = ["threads", "issues", "pulls", "people"].includes(kind)
        ? lookupRoles(idx, kind === "people" ? title : author, meta)
        : { roles: [], affiliation: undefined };
      return {
        id,
        url,
        ...(title ? { title } : {}),
        ...(date ? { date } : {}),
        ...(author ? { author } : {}),
        ...(roles.length ? { roles } : {}),
        ...(affiliation ? { affiliation } : {}),
        excerpt,
      };
    }),
  };
}

export function scanDocs(
  sql: SqlStorage,
  version: string,
  idx: RoleIndex,
  pattern: string,
  ignoreCase: boolean,
  filters: Filters = {},
) {
  let re: RE2JS;
  try {
    re = RE2JS.compile(pattern, RE2JS.MULTILINE | (ignoreCase ? RE2JS.CASE_INSENSITIVE : 0));
  } catch (error) {
    throw new Error(`Invalid regex: ${(error as Error).message}`);
  }
  const base = whereWithRole(idx, { ...filters, contains: undefined });
  const offset = Math.max(0, Math.min(MAX_OFFSET, filters.offset ?? 0));
  const maxMatches = Math.max(1, Math.min(200, filters.limit ?? 50));
  const total = sql
    .exec<{ n: number }>(
      `SELECT count(*) n FROM documents WHERE version=?${base.sql}`,
      version,
      ...base.bindings,
    )
    .one().n;
  const BATCH = 100;
  const MAX_BYTES = 8_000_000;
  const MAX_MS = 1_500;
  const startedAt = Date.now();
  const items = [];
  let scanned = 0,
    bytes = 0;
  scanLoop: while (
    offset + scanned < total &&
    items.length < maxMatches &&
    bytes < MAX_BYTES &&
    (scanned === 0 || Date.now() - startedAt < MAX_MS)
  ) {
    const rows = sql
      .exec<
        Pick<Stored, "id" | "kind" | "url" | "title" | "date" | "author" | "metadata" | "text">
      >(
        `SELECT id,kind,url,title,date,author,metadata,text FROM documents WHERE version=?${base.sql} ORDER BY date,id LIMIT ? OFFSET ?`,
        version,
        ...base.bindings,
        BATCH,
        offset + scanned,
      )
      .toArray();
    if (!rows.length) break;
    for (const d of rows) {
      if (scanned > 0 && (bytes >= MAX_BYTES || Date.now() - startedAt >= MAX_MS)) break scanLoop;
      scanned++;
      bytes += d.text.length;
      const m = re.matcher(d.text);
      const hits: { line: number; text: string }[] = [];
      let line = 1,
        counted = 0,
        lastHitLine = 0;
      while (hits.length < 5 && m.find()) {
        const start = m.start();
        for (
          let i = d.text.indexOf("\n", counted);
          i !== -1 && i < start;
          i = d.text.indexOf("\n", i + 1)
        ) {
          line++;
          counted = i + 1;
        }
        if (line === lastHitLine) continue;
        lastHitLine = line;
        const from = d.text.lastIndexOf("\n", start - 1) + 1;
        const end = d.text.indexOf("\n", m.end());
        hits.push({
          line,
          text: d.text.slice(from, Math.min(end < 0 ? d.text.length : end, from + 300)),
        });
      }
      if (hits.length) {
        const meta = d.metadata ? (JSON.parse(d.metadata) as Record<string, unknown>) : undefined;
        const { roles, affiliation } = ["threads", "issues", "pulls", "people"].includes(d.kind)
          ? lookupRoles(idx, d.kind === "people" ? d.title : d.author, meta)
          : { roles: [], affiliation: undefined };
        items.push({
          id: d.id,
          url: d.url,
          title: d.title,
          date: d.date,
          ...(d.author ? { author: d.author } : {}),
          ...(roles.length ? { roles } : {}),
          ...(affiliation ? { affiliation } : {}),
          hits,
        });
        if (items.length >= maxMatches) break scanLoop;
      }
    }
    if (rows.length < BATCH) break;
  }
  const next = offset + scanned;
  return {
    items,
    matches: items.length,
    scanned,
    total,
    ...continuation(next < total, next),
    version,
  };
}

export function listLabels(sql: SqlStorage, version: string, filters: Filters = {}) {
  const clause = where({ ...filters, kind: "issues" });
  const limit = Math.max(1, Math.min(200, filters.limit ?? 100));
  const offset = Math.max(0, Math.min(MAX_OFFSET, filters.offset ?? 0));
  const rows = sql
    .exec<{ label: string; count: number }>(
      `SELECT j.value label, count(*) count
       FROM documents, json_each(documents.labels) j
       WHERE documents.version=?${clause.sql}
       GROUP BY j.value
       ORDER BY count DESC, label ASC
       LIMIT ? OFFSET ?`,
      version,
      ...clause.bindings,
      limit + 1,
      offset,
    )
    .toArray();
  return {
    labels: rows.slice(0, limit),
    ...continuation(rows.length > limit, offset + limit),
    version,
  };
}

export function listThreads(
  sql: SqlStorage,
  version: string,
  idx: RoleIndex,
  filters: Filters = {},
) {
  const clause = whereWithRole(idx, { ...filters, kind: "threads" });
  const limit = Math.max(1, Math.min(200, filters.limit ?? 50));
  const offset = Math.max(0, Math.min(MAX_OFFSET, filters.offset ?? 0));
  const minMessages = Math.max(1, Math.min(10_000, filters.min_messages ?? 1));
  const orderBy =
    filters.sort === "oldest"
      ? "firstDate ASC, threadKey ASC"
      : filters.sort === "messages"
        ? "messages DESC, lastDate DESC, threadKey ASC"
        : filters.sort === "participants"
          ? "participants DESC, lastDate DESC, threadKey ASC"
          : "lastDate DESC, threadKey DESC";
  const rows = sql
    .exec<{
      threadKey: string;
      firstMeta: string;
      messages: number;
      participants: number;
      firstDate: string;
      lastDate: string;
    }>(
      `SELECT
         CASE WHEN thread != '' THEN thread ELSE id END AS threadKey,
         min((CASE WHEN date != '' THEN date ELSE '9999' END) || char(0) || id || char(0) || url || char(0) || title) AS firstMeta,
         count(*) AS messages,
         count(DISTINCT CASE WHEN author != '' THEN author END) AS participants,
         min(date) AS firstDate,
         max(date) AS lastDate
       FROM documents
       WHERE version=?${clause.sql}
       GROUP BY threadKey
       HAVING count(*) >= ?
       ORDER BY ${orderBy}
       LIMIT ? OFFSET ?`,
      version,
      ...clause.bindings,
      minMessages,
      limit + 1,
      offset,
    )
    .toArray();
  return {
    items: rows.slice(0, limit).map((r) => {
      const [, firstId = "", url = "", ...subjectParts] = r.firstMeta.split("\0");
      return {
        thread: r.threadKey,
        subject: subjectParts.join("\0"),
        messages: r.messages,
        participants: r.participants,
        firstDate: r.firstDate,
        lastDate: r.lastDate,
        firstId,
        url,
      };
    }),
    ...continuation(rows.length > limit, offset + limit),
    version,
  };
}

export function findReplies(
  sql: SqlStorage,
  version: string,
  idx: RoleIndex,
  messageId: string,
  filters: Filters = {},
) {
  const limit = Math.max(1, Math.min(100, filters.limit ?? 20));
  const offset = Math.max(0, Math.min(MAX_OFFSET, filters.offset ?? 0));
  const BODY_CAP = 4000;
  const raw = messageId.trim();

  let anchor = sql
    .exec<Stored>(
      `SELECT * FROM documents WHERE version=? AND (id=? OR (kind='threads' AND (substr(id, -length(?) - 1) = '/' || ? OR json_extract(metadata,'$.messageId')=?))) LIMIT 1`,
      version,
      raw,
      raw,
      raw,
      raw,
    )
    .toArray()[0];
  let passedThread = false;
  let threadKey = anchor ? anchor.thread || anchor.id : "";
  if (!anchor) {
    const byThread = sql
      .exec<Stored>(
        "SELECT * FROM documents WHERE version=? AND kind='threads' AND thread=? ORDER BY date ASC, id ASC LIMIT 1",
        version,
        raw,
      )
      .toArray()[0];
    if (byThread) {
      anchor = byThread;
      threadKey = raw;
      passedThread = true;
    }
  }
  if (!anchor) {
    return {
      items: [],
      total: 0,
      threadMessages: 0,
      mode: "not_found" as const,
      ...continuation(false, 0),
      version,
    };
  }

  const threadRows = sql
    .exec<Stored>(
      `SELECT * FROM documents WHERE version=? AND kind='threads' AND (thread=? OR id=?) ORDER BY date ASC, id ASC`,
      version,
      threadKey,
      threadKey,
    )
    .toArray();
  const unpacked = threadRows.map(unpack);
  const idForKey = new Map<string, string>();
  for (const d of unpacked) {
    idForKey.set(d.id, d.id);
    const slash = d.id.lastIndexOf("/");
    if (slash > 0) idForKey.set(d.id.slice(slash + 1), d.id);
    const mid = typeof d.metadata.messageId === "string" ? d.metadata.messageId : "";
    if (mid) idForKey.set(mid, d.id);
  }
  const children = new Map<string, string[]>();
  let edgeCount = 0;
  for (const d of unpacked) {
    if (!d.replyTo) continue;
    const parent = idForKey.get(d.replyTo) ?? d.replyTo;
    if (parent === d.id) continue;
    edgeCount++;
    const list = children.get(parent);
    if (list) list.push(d.id);
    else children.set(parent, [d.id]);
  }

  const wholeThread = Boolean(passedThread || filters.include_thread || edgeCount === 0);
  let selected: typeof unpacked;
  let mode: "reply_tree" | "whole_thread";
  if (wholeThread) {
    selected = unpacked;
    mode = "whole_thread";
  } else {
    const visited = new Set<string>();
    const queue = [anchor.id];
    const anchorMid =
      typeof JSON.parse(anchor.metadata).messageId === "string"
        ? (JSON.parse(anchor.metadata).messageId as string)
        : "";
    if (anchorMid && anchorMid !== anchor.id) queue.push(anchorMid);
    while (queue.length) {
      const cur = queue.shift()!;
      for (const childId of children.get(cur) ?? []) {
        if (!visited.has(childId) && childId !== anchor.id) {
          visited.add(childId);
          queue.push(childId);
        }
      }
    }
    selected = unpacked.filter((d) => visited.has(d.id));
    mode = "reply_tree";
  }

  if (filters.role) {
    const needle = filters.role.trim().toLowerCase();
    selected = selected.filter((d) =>
      lookupRoles(idx, d.author, d.metadata).roles.some((r) => r.toLowerCase().includes(needle)),
    );
  }
  if (filters.author) {
    const needle = filters.author.trim().toLowerCase();
    selected = selected.filter((d) => d.author.toLowerCase().includes(needle));
  }
  if (filters.since) selected = selected.filter((d) => d.date >= filters.since!);
  if (filters.until) {
    const u = filters.until.slice(0, 10) + "T23:59:59.999Z";
    selected = selected.filter((d) => d.date <= u);
  }

  const page = selected.slice(offset, offset + limit).map((d) => {
    const truncated = d.text.length > BODY_CAP;
    return attachRoles(idx, {
      ...d,
      text: truncated ? d.text.slice(0, BODY_CAP) : d.text,
      partial: truncated,
    });
  });
  const anchorInfo = attachRoles(idx, unpack(anchor));
  return {
    anchor: {
      id: anchorInfo.id,
      title: anchorInfo.title,
      author: anchorInfo.author,
      date: anchorInfo.date,
      url: anchorInfo.url,
      ...(anchorInfo.roles ? { roles: anchorInfo.roles } : {}),
      ...(anchorInfo.affiliation ? { affiliation: anchorInfo.affiliation } : {}),
    },
    thread: threadKey,
    mode,
    total: selected.length,
    threadMessages: unpacked.length,
    items: page,
    ...continuation(offset + limit < selected.length, offset + limit),
    version,
  };
}

export function listPeople(
  sql: SqlStorage,
  version: string,
  idx: RoleIndex,
  filters: Filters = {},
) {
  const limit = Math.max(1, Math.min(200, filters.limit ?? 50));
  const offset = Math.max(0, Math.min(MAX_OFFSET, filters.offset ?? 0));
  const hasNative =
    sql
      .exec<{ n: number }>(
        "SELECT count(*) n FROM documents WHERE version=? AND kind='people'",
        version,
      )
      .one().n > 0;
  if (hasNative) {
    const clause = whereWithRole(idx, { ...filters, kind: "people" });
    const rows = sql
      .exec<Stored>(
        `SELECT version,id,kind,title,'' text,url,date,author,thread,replyTo,state,labels,metadata,hash
         FROM documents WHERE version=?${clause.sql}`,
        version,
        ...clause.bindings,
      )
      .toArray()
      .map((row) => {
        const item = attachRoles(idx, unpack(row));
        const { text: _t, ...rest } = item;
        const m = rest.metadata as {
          automated?: boolean;
          emails?: string[];
          aliases?: string[];
          records?: number;
        };
        const automated =
          Boolean(m.automated) || isAutomatedIdentity(rest.title, m.emails, m.aliases);
        const records = typeof m.records === "number" ? m.records : 0;
        return { item: rest, automated, records };
      });
    rows.sort(
      (a, b) =>
        Number(a.automated) - Number(b.automated) ||
        b.records - a.records ||
        a.item.title.localeCompare(b.item.title),
    );
    return {
      items: rows.slice(offset, offset + limit).map((r) => r.item),
      ...continuation(offset + limit < rows.length, offset + limit),
      version,
    };
  }
  if (!idx.seedPeople.length) {
    return {
      items: [],
      ...continuation(false, 0),
      version,
      reason: "no_people_records" as const,
      note: "This corpus has no consolidated people records; filter by author instead.",
    };
  }
  let rows = idx.seedPeople;
  if (filters.contains) {
    const q = filters.contains.trim().toLowerCase();
    rows = rows.filter(
      (p) =>
        p.name.toLowerCase().includes(q) ||
        (p.email?.toLowerCase().includes(q) ?? false) ||
        (p.affiliation?.toLowerCase().includes(q) ?? false) ||
        (p.documents?.toLowerCase().includes(q) ?? false),
    );
  }
  if (filters.role) {
    const q = filters.role.trim().toLowerCase();
    rows = rows.filter((p) => p.roles.some((r) => r.toLowerCase().includes(q)));
  }
  rows = [...rows].sort(
    (a, b) =>
      Number(isAutomatedIdentity(a.name, a.email ? [a.email] : [])) -
      Number(isAutomatedIdentity(b.name, b.email ? [b.email] : [])),
  );
  const page = rows.slice(offset, offset + limit).map((p) => ({
    id: `people/${p.name.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`,
    kind: "people",
    title: p.name,
    roles: p.roles,
    ...(p.affiliation ? { affiliation: p.affiliation } : {}),
    ...(p.email ? { email: p.email } : {}),
    ...(p.documents ? { documents: p.documents } : {}),
  }));
  return {
    items: page,
    ...continuation(offset + limit < rows.length, offset + limit),
    version,
    source: "digests/people",
  };
}

function normTitle(s: string) {
  return s
    .toLowerCase()
    .replace(/[\p{P}\p{S}\s]+/gu, " ")
    .trim();
}

export function searchDocs(
  sql: SqlStorage,
  version: string,
  idx: RoleIndex,
  legacyFts: boolean,
  query: string,
  filters: Filters = {},
  chars = 1200,
) {
  const rawTokens = query.match(/[\p{L}\p{N}_]+/gu)?.slice(0, 30) ?? [];
  if (!rawTokens.length) return { items: [], mode: "lexical" as const };
  const meaningful = rawTokens.filter((t) => !SEARCH_STOP_WORDS.has(t.toLowerCase()));
  const tokens = meaningful.length ? meaningful : rawTokens;
  const clause = whereWithRole(idx, filters, "documents.");
  const limit = Math.min(100, filters.limit ?? 20);
  const pool = Math.min(200, Math.max(limit * 3, 40));
  const cap = Math.max(0, Math.min(20_000, Math.floor(chars)));
  const textExpr =
    cap === 0
      ? "'' text, (length(documents.text) > 0) partial"
      : "substr(documents.text, 1, ?) text, (length(documents.text) > ?) partial";
  const ftsSql = legacyFts
    ? `SELECT documents.version,documents.id,documents.kind,documents.title,${textExpr},documents.url,documents.date,documents.author,documents.thread,documents.replyTo,documents.state,documents.labels,documents.metadata,documents.hash,bm25(search, 0, 0, 5.0, 1.0) score
       FROM search JOIN documents USING(version,id)
       WHERE search MATCH ? AND documents.version=?${clause.sql} ORDER BY score LIMIT ?`
    : `SELECT documents.version,documents.id,documents.kind,documents.title,${textExpr},documents.url,documents.date,documents.author,documents.thread,documents.replyTo,documents.state,documents.labels,documents.metadata,documents.hash,bm25(search_fts, 5.0, 1.0) score
       FROM search_fts JOIN documents ON documents.rowid = search_fts.rowid
       WHERE search_fts MATCH ? AND documents.version=?${clause.sql} ORDER BY score LIMIT ?`;
  const runFts = (expr: string, maxRows: number) =>
    sql
      .exec<Stored & { score: number; partial: number }>(
        ftsSql,
        ...(cap === 0 ? [] : [cap, cap]),
        expr,
        version,
        ...clause.bindings,
        maxRows,
      )
      .toArray();
  const normQuery = normTitle(query);
  const titleMatchById = new Map<string, "exact" | "phrase" | "all">();
  const titleRows = runFts(tokens.map((t) => `title:"${t}"`).join(" AND "), Math.min(pool, 50))
    .map((r) => {
      const nt = normTitle(r.title);
      const tier = normQuery && nt === normQuery ? 0 : normQuery && nt.includes(normQuery) ? 1 : 2;
      titleMatchById.set(r.id, tier === 0 ? "exact" : tier === 1 ? "phrase" : "all");
      return { row: r, tier, len: nt.length };
    })
    .sort((a, b) => a.tier - b.tier || a.len - b.len || a.row.score - b.row.score)
    .map((x) => x.row);
  const andRows = runFts(tokens.map((t) => `"${t}"`).join(" AND "), pool);
  const andIds = new Set([...titleRows.map((r) => r.id), ...andRows.map((r) => r.id)]);
  const seenIds = new Set(titleRows.map((r) => r.id));
  const rows = [...titleRows];
  for (const r of andRows) {
    if (seenIds.has(r.id)) continue;
    seenIds.add(r.id);
    rows.push(r);
  }
  if (tokens.length > 1 && rows.length < pool) {
    const lowerTokens = [...new Set(tokens.map((t) => t.toLowerCase()))];
    const orRows = runFts(tokens.map((t) => `"${t}"`).join(" OR "), Math.min(200, pool * 2))
      .filter((r) => !andIds.has(r.id))
      .map((r) => {
        const hay = `${r.title}\n${r.text}`.toLowerCase();
        let matched = 0;
        for (const tok of lowerTokens) if (hay.includes(tok)) matched++;
        return { row: r, matched };
      })
      .sort((a, b) => b.matched - a.matched || a.row.score - b.row.score);
    for (const { row } of orRows) {
      rows.push(row);
      if (rows.length >= pool) break;
    }
  }
  type SearchItem = ReturnType<typeof unpack> & {
    roles?: string[];
    affiliation?: string;
    score: number;
    partial: boolean;
    threadHits?: number;
    allTerms?: boolean;
    titleMatch?: "exact" | "phrase" | "all";
  };
  const scoreWithTitle = (row: Stored & { score: number }) => {
    const tm = titleMatchById.get(row.id);
    const bonus = tm === "exact" ? 50 : tm === "phrase" ? 25 : tm === "all" ? 10 : 0;
    return -row.score + bonus;
  };
  const hideOldDrafts = !filters.include_old_revisions && !filters.file;
  const byGroup = new Map<string, { item: SearchItem; count: number }>();
  const items: SearchItem[] = [];
  for (const row of rows) {
    if (hideOldDrafts && row.kind === "drafts" && idx.supersededDrafts.has(row.id)) continue;
    const key = searchGroupKey(row, filters);
    const existing = byGroup.get(key);
    const tm = titleMatchById.get(row.id);
    const rowScore = scoreWithTitle(row);
    if (existing) {
      if (row.kind === "drafts") {
        // When collapsing revisions of the same draft, surface the newer revision id.
        if (row.id > existing.item.id) {
          const idxPos = items.indexOf(existing.item);
          const bestTm = tm ?? existing.item.titleMatch;
          const newer: SearchItem = attachRoles(idx, {
            ...unpack(row),
            score: Math.max(existing.item.score, rowScore),
            partial: Boolean(row.partial),
            ...(andIds.has(row.id) || existing.item.allTerms ? { allTerms: true } : {}),
            ...(bestTm ? { titleMatch: bestTm } : {}),
          });
          existing.item = newer;
          if (idxPos >= 0) items[idxPos] = newer;
        }
      } else {
        existing.count++;
        existing.item.threadHits = existing.count;
      }
      continue;
    }
    if (items.length >= limit) continue;
    const item: SearchItem = attachRoles(idx, {
      ...unpack(row),
      score: rowScore,
      partial: Boolean(row.partial),
      ...(andIds.has(row.id) ? { allTerms: true } : {}),
      ...(tm ? { titleMatch: tm } : {}),
    });
    byGroup.set(key, { item, count: 1 });
    items.push(item);
  }
  return { items, mode: "lexical" as const, exhaustive: false };
}

export function resolveSearchChunks(
  sql: SqlStorage,
  version: string,
  idx: RoleIndex,
  legacyFts: boolean,
  indexing: { indexed: number; eligible: number },
  hits: ChunkHit[],
  filters: Filters = {},
  lexicalQuery?: string,
) {
  const limit = Math.max(1, Math.min(50, filters.limit ?? 20));
  const capped = hits.slice(0, 100);
  const hideOldDrafts = !filters.include_old_revisions && !filters.file;
  const idSet = new Set(capped.map((h) => h.id));
  // If a Vectorize hit points to a superseded draft revision (before sweep completes), also fetch its latest revision.
  if (hideOldDrafts && idx.supersededDrafts.size) {
    for (const h of capped) {
      if (!idx.supersededDrafts.has(h.id)) continue;
      const latestId = idx.latestDraftByStem.get(h.id.replace(/-\d{2}$/, ""));
      if (latestId) idSet.add(latestId);
    }
  }
  const uniqueIds = [...idSet];
  type ChunkRow = Pick<
    Stored,
    "id" | "url" | "title" | "date" | "author" | "kind" | "thread" | "hash" | "text" | "metadata"
  >;
  const byId = new Map<string, ChunkRow>();
  if (uniqueIds.length) {
    const clause = whereWithRole(idx, filters);
    const placeholders = uniqueIds.map(() => "?").join(",");
    for (const row of sql
      .exec<ChunkRow>(
        `SELECT id,url,title,date,author,kind,thread,hash,text,metadata FROM documents WHERE version=? AND id IN (${placeholders})${clause.sql}`,
        version,
        ...uniqueIds,
        ...clause.bindings,
      )
      .toArray()) {
      byId.set(row.id, row);
    }
  }
  type ResolvedItem = {
    id: string;
    url: string;
    title: string;
    date: string;
    author: string;
    roles?: string[];
    affiliation?: string;
    kind: string;
    thread?: string;
    score: number;
    startLine?: number;
    endLine?: number;
    text: string;
    partial?: boolean;
    threadHits?: number;
  };
  const semById = new Map<string, ResolvedItem>();
  for (const hit of capped) {
    const rawRow = byId.get(hit.id);
    if (!rawRow || rawRow.hash !== hit.hash) continue;
    let row = rawRow;
    let promoted = false;
    if (hideOldDrafts && rawRow.kind === "drafts" && idx.supersededDrafts.has(rawRow.id)) {
      const latestId = idx.latestDraftByStem.get(rawRow.id.replace(/-\d{2}$/, ""));
      const latestRow = latestId ? byId.get(latestId) : undefined;
      if (!latestRow) continue;
      row = latestRow;
      promoted = true;
    }
    if (semById.has(row.id)) continue;
    const startLine = Math.max(1, Math.floor(hit.startLine || 1));
    const endLine = Math.max(startLine, Math.floor(hit.endLine || startLine));
    const win = windowText(row.text, startLine, endLine - startLine + 1);
    const meta = row.metadata ? (JSON.parse(row.metadata) as Record<string, unknown>) : undefined;
    const { roles, affiliation } = ["threads", "issues", "pulls", "people"].includes(row.kind)
      ? lookupRoles(idx, row.author, meta)
      : { roles: [], affiliation: undefined };
    const snippet = win.text.length > 500 ? win.text.slice(0, 500) : win.text;
    semById.set(row.id, {
      id: row.id,
      url: row.url,
      title: row.title,
      date: row.date,
      author: row.author,
      ...(roles.length ? { roles } : {}),
      ...(affiliation ? { affiliation } : {}),
      kind: row.kind,
      ...(row.thread ? { thread: row.thread } : {}),
      score: hit.score,
      ...(promoted ? {} : { startLine: win.start, endLine: win.end }),
      text: snippet,
      ...(win.text.length > 500 || win.partial ? { partial: true } : {}),
    });
  }
  const semList = [...semById.values()];
  const semanticCount = semList.length;

  const lexItems = lexicalQuery
    ? searchDocs(
        sql,
        version,
        idx,
        legacyFts,
        lexicalQuery,
        { ...filters, limit: Math.min(50, Math.max(limit * 2, 20)) },
        500,
      ).items
    : [];

  const RRF_K = 60;
  type Entry = {
    item: ResolvedItem;
    semRrf: number;
    lexRrf: number;
    docIds: Set<string>;
    extraHits: number;
  };
  const byGroup = new Map<string, Entry>();
  const mergeHit = (
    source: "sem" | "lex",
    item: ResolvedItem,
    rank: number,
    weight: number,
    preferContent: boolean,
    extraThreadHits = 0,
  ) => {
    const key = searchGroupKey(item, filters);
    const add = weight / (RRF_K + rank);
    const cur = byGroup.get(key);
    if (!cur) {
      byGroup.set(key, {
        item: { ...item },
        semRrf: source === "sem" ? add : 0,
        lexRrf: source === "lex" ? add : 0,
        docIds: new Set([item.id]),
        extraHits: extraThreadHits,
      });
      return;
    }
    if (source === "sem" && cur.semRrf === 0) cur.semRrf = add;
    if (source === "lex" && cur.lexRrf === 0) cur.lexRrf = add;
    cur.docIds.add(item.id);
    cur.extraHits = Math.max(cur.extraHits, extraThreadHits);
    if (cur.item.kind === "drafts" && item.id > cur.item.id) {
      cur.item = { ...item };
    } else if (preferContent && cur.item.startLine === undefined && item.startLine !== undefined) {
      cur.item = { ...item };
    }
  };

  semList.forEach((item, idxPos) => mergeHit("sem", item, idxPos + 1, 1, true));
  lexItems.forEach((raw, idxPos) => {
    const item: ResolvedItem = {
      id: raw.id,
      url: raw.url,
      title: raw.title,
      date: raw.date,
      author: raw.author,
      ...(raw.roles?.length ? { roles: raw.roles } : {}),
      ...(raw.affiliation ? { affiliation: raw.affiliation } : {}),
      kind: raw.kind,
      ...(raw.thread ? { thread: raw.thread } : {}),
      score: raw.score,
      text: raw.text,
      ...(raw.partial ? { partial: true } : {}),
    };
    const weight =
      raw.titleMatch === "exact"
        ? 3.5
        : raw.titleMatch === "phrase"
          ? 2.5
          : raw.allTerms
            ? 2
            : 0.75;
    mergeHit("lex", item, idxPos + 1, weight, false, Math.max(0, (raw.threadHits ?? 1) - 1));
  });

  const ranked = [...byGroup.values()]
    .sort((a, b) => b.semRrf + b.lexRrf - (a.semRrf + a.lexRrf) || b.item.score - a.item.score)
    .slice(0, limit)
    .map((entry) => {
      const totalHits = entry.docIds.size + entry.extraHits;
      const rrf = entry.semRrf + entry.lexRrf;
      return {
        ...entry.item,
        score: Number(rrf.toFixed(6)),
        ...(entry.item.kind !== "drafts" && totalHits > 1 ? { threadHits: totalHits } : {}),
      };
    });

  return { items: ranked, semanticCount, version, ...indexing };
}
