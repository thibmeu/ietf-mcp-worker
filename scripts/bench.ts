#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const argv = process.argv.slice(2);
const flag = (name: string) => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
};
const hasFlag = (name: string) => argv.includes(name);

const baseUrl = new URL(
  flag("--url") ?? process.env.IETF_MCP_URL ?? "https://ietf-mcp.thibmeu.com/mcp",
);
const runs = Math.max(1, Number(flag("--runs") ?? "2"));
const cold = hasFlag("--cold");
const jsonOut = flag("--json");
const noLocal = hasFlag("--no-ietf-llm");
const localBin = noLocal ? undefined : (flag("--ietf-llm") ?? findIetfLlm());

function findIetfLlm(): string | undefined {
  try {
    return execFileSync("which", ["ietf-llm-mcp"], { encoding: "utf8" }).trim() || undefined;
  } catch {
    return undefined;
  }
}

let lastServerMs: number | null = null;
const timedFetch: typeof fetch = async (input, init) => {
  const res = await fetch(input, init);
  const st = res.headers.get("server-timing");
  const m = st ? /mcp;dur=([\d.]+)/.exec(st) : null;
  if (m) lastServerMs = Math.round(Number(m[1]));
  return res;
};

type CallResult = {
  ok: boolean;
  ms: number;
  serverMs: number | null;
  chars: number;
  truncated: boolean;
  error?: string;
};

async function callTool(
  client: Client,
  name: string,
  args: Record<string, unknown>,
  trackServer = false,
): Promise<CallResult> {
  if (trackServer) lastServerMs = null;
  const t0 = performance.now();
  try {
    const res = await client.callTool({ name, arguments: args });
    const ms = Math.round(performance.now() - t0);
    const text = ((res.content ?? []) as { type: string; text?: string }[])
      .filter((c) => c.type === "text")
      .map((c) => c.text ?? "")
      .join("\n");
    let truncated = false;
    try {
      const parsed = JSON.parse(text);
      if (parsed?.partial && /Output exceeded/.test(String(parsed.reason))) truncated = true;
    } catch {}
    return {
      ok: !res.isError,
      ms,
      serverMs: trackServer ? lastServerMs : null,
      chars: text.length,
      truncated,
      ...(res.isError ? { error: text.slice(0, 120) } : {}),
    };
  } catch (err) {
    return {
      ok: false,
      ms: Math.round(performance.now() - t0),
      serverMs: trackServer ? lastServerMs : null,
      chars: 0,
      truncated: false,
      error: String(err).slice(0, 120),
    };
  }
}

type BenchCase = {
  id: string;
  worker: { tool: string; args: Record<string, unknown> };
  local: { tool: string; args: Record<string, unknown> };
};

const CASES: BenchCase[] = [
  {
    id: "list_corpora",
    worker: { tool: "list_corpora", args: {} },
    local: { tool: "list_corpora", args: {} },
  },
  {
    id: "overview:httpbis",
    worker: { tool: "overview", args: { corpus: "httpbis" } },
    local: { tool: "overview", args: { corpus: "httpbis" } },
  },
  {
    id: "overview:webbotauth",
    worker: { tool: "overview", args: { corpus: "webbotauth" } },
    local: { tool: "overview", args: { corpus: "webbotauth" } },
  },
  {
    id: "find_efforts",
    worker: {
      tool: "find_efforts",
      args: { query: "web bot authentication", limit: 5 },
    },
    local: {
      tool: "find_efforts",
      args: { query: "web bot authentication", limit: 5 },
    },
  },
  {
    id: "list_labels:httpbis",
    worker: { tool: "list_labels", args: { corpus: "httpbis" } },
    local: { tool: "list_labels", args: { corpus: "httpbis" } },
  },
  {
    id: "list_meetings:webbotauth",
    worker: { tool: "read_digest", args: { corpus: "webbotauth", kind: "sessions" } },
    local: { tool: "list_meetings", args: { corpus: "webbotauth" } },
  },
  {
    id: "search:httpbis_cache",
    worker: {
      tool: "search_corpus",
      args: { corpus: "httpbis", query: "cache invalidation", limit: 5 },
    },
    local: {
      tool: "search_corpus",
      args: { corpus: "httpbis", query: "cache invalidation", limit: 5 },
    },
  },
  {
    id: "search:webbot_keys",
    worker: {
      tool: "search_corpus",
      args: {
        corpus: "webbotauth",
        query: "signature key directory",
        limit: 5,
      },
    },
    local: {
      tool: "search_corpus",
      args: {
        corpus: "webbotauth",
        query: "signature key directory",
        limit: 5,
      },
    },
  },
  {
    id: "search:ai_disclosure",
    worker: {
      tool: "search_corpus",
      args: { corpus: "ai-in-standards", query: "disclosure policy", limit: 5 },
    },
    local: {
      tool: "search_corpus",
      args: { corpus: "ai-in-standards", query: "disclosure policy", limit: 5 },
    },
  },
  {
    id: "grep:httpbis_rfc9111",
    worker: {
      tool: "grep_corpus",
      args: { corpus: "httpbis", pattern: "RFC 9111", limit: 5 },
    },
    local: {
      tool: "grep_corpus",
      args: { corpus: "httpbis", pattern: "RFC 9111", limit: 5 },
    },
  },
  {
    id: "read_topic:webbot",
    worker: {
      tool: "search_corpus",
      args: { corpus: "webbotauth", query: "key discovery", sort: "date", limit: 5 },
    },
    local: {
      tool: "read_topic",
      args: { corpus: "webbotauth", query: "key discovery", limit: 5 },
    },
  },
  {
    id: "get_draft:section2",
    worker: {
      tool: "get_draft",
      args: { id: "draft-ietf-httpbis-cache-groups", section: "2" },
    },
    local: {
      tool: "get_draft",
      args: { name: "draft-ietf-httpbis-cache-groups", section: "2" },
    },
  },
  {
    id: "get_rfc_info:9111",
    worker: { tool: "get_rfc_info", args: { rfc: "9111" } },
    local: { tool: "get_rfc_info", args: { rfc: "9111" } },
  },
  {
    id: "search_rfc_index",
    worker: { tool: "search_rfcs", args: { query: "http caching", mode: "index" } },
    local: { tool: "search_rfc_index", args: { query: "http caching" } },
  },
  {
    id: "search_rfc_text",
    worker: {
      tool: "search_rfcs",
      args: { query: "stale-while-revalidate", mode: "text", limit: 5 },
    },
    local: {
      tool: "search_rfc_text",
      args: { query: "stale-while-revalidate", limit: 5 },
    },
  },
  {
    id: "get_rfc_section:9111",
    worker: {
      tool: "get_rfc_section",
      args: { rfc: "9111", section: "4.2" },
    },
    local: { tool: "get_rfc_section", args: { rfc: "9111", section: "4.2" } },
  },
  {
    id: "get_group_info",
    worker: { tool: "get_group_info", args: { group: "httpbis" } },
    local: { tool: "get_group_info", args: { acronym: "httpbis" } },
  },
  {
    id: "list_milestones",
    worker: { tool: "list_milestones", args: { group: "httpbis" } },
    local: { tool: "list_milestones", args: { group: "httpbis" } },
  },
  {
    id: "group_timeline",
    worker: { tool: "group_timeline", args: { group: "httpbis" } },
    local: { tool: "group_timeline", args: { acronym: "httpbis" } },
  },
  {
    id: "draft_status",
    worker: {
      tool: "draft_status",
      args: { name: "draft-ietf-httpbis-cache-groups" },
    },
    local: {
      tool: "draft_status",
      args: { name: "draft-ietf-httpbis-cache-groups" },
    },
  },
  {
    id: "review_record",
    worker: {
      tool: "review_record",
      args: { name: "draft-ietf-httpbis-cache-groups" },
    },
    local: {
      tool: "review_record",
      args: { name: "draft-ietf-httpbis-cache-groups" },
    },
  },
];

type Workflow = {
  id: string;
  code: string;
  classicSteps: { tool: string; args: Record<string, unknown> }[];
  localSteps: { tool: string; args: Record<string, unknown> }[];
};

const WORKFLOWS: Workflow[] = [
  {
    id: "wg_briefing:httpbis",
    code: `async () => {
      const [ov, labels, info, ms] = await Promise.all([
        ietf.call("overview", { corpus: "httpbis" }),
        ietf.call("list_labels", { corpus: "httpbis", limit: 10 }),
        ietf.call("get_group_info", { group: "httpbis" }),
        ietf.call("list_milestones", { group: "httpbis" }),
      ]);
      return {
        docs: ov.coverage.reduce((n, c) => n + c.documents, 0),
        topLabels: labels.labels.slice(0, 5),
        group: info.items[0]?.name,
        milestones: ms.items.length,
      };
    }`,
    classicSteps: [
      { tool: "overview", args: { corpus: "httpbis" } },
      { tool: "list_labels", args: { corpus: "httpbis", limit: 10 } },
      { tool: "get_group_info", args: { group: "httpbis" } },
      { tool: "list_milestones", args: { group: "httpbis" } },
    ],
    localSteps: [
      { tool: "overview", args: { corpus: "httpbis" } },
      { tool: "list_labels", args: { corpus: "httpbis" } },
      { tool: "get_group_info", args: { acronym: "httpbis" } },
      { tool: "list_milestones", args: { group: "httpbis" } },
    ],
  },
  {
    id: "rfc_deep_dive:9111",
    code: `async () => {
      const [info, idx, sec, hits] = await Promise.all([
        ietf.call("get_rfc_info", { rfc: 9111 }),
        ietf.call("search_rfcs", { query: "http caching", mode: "index", limit: 5 }),
        ietf.call("get_rfc_section", { rfc: 9111, section: "4.2", lines: 80 }),
        ietf.call("search_rfcs", { query: "stale-while-revalidate", mode: "text", limit: 3 }),
      ]);
      return {
        status: info.status,
        citedBy: info.citedBy?.count,
        relatedRfcs: idx.items.map(x => x.rfc),
        swrTop: hits.items.map(x => x.id),
        secLines: sec.end - sec.start + 1,
      };
    }`,
    classicSteps: [
      { tool: "get_rfc_info", args: { rfc: "9111" } },
      { tool: "search_rfcs", args: { query: "http caching", mode: "index", limit: 5 } },
      {
        tool: "get_rfc_section",
        args: { rfc: "9111", section: "4.2", lines: 80 },
      },
      {
        tool: "search_rfcs",
        args: { query: "stale-while-revalidate", mode: "text", limit: 3 },
      },
    ],
    localSteps: [
      { tool: "get_rfc_info", args: { rfc: "9111" } },
      { tool: "search_rfc_index", args: { query: "http caching" } },
      { tool: "get_rfc_section", args: { rfc: "9111", section: "4.2" } },
      {
        tool: "search_rfc_text",
        args: { query: "stale-while-revalidate", limit: 3 },
      },
    ],
  },
  {
    id: "draft_triage:cache-groups",
    code: `async () => {
      const name = "draft-ietf-httpbis-cache-groups";
      const [st, au, rev, sec] = await Promise.all([
        ietf.call("draft_status", { name }),
        ietf.call("draft_authors", { name }),
        ietf.call("review_record", { name }),
        ietf.call("get_draft", { id: name, section: "2" }),
      ]);
      return {
        rev: st.items[0]?.rev,
        authors: au.items.map(a => a.email),
        reviews: rev.reviews.items.length,
        ballots: rev.ballots.items.length,
        sectionChars: sec.text.length,
      };
    }`,
    classicSteps: [
      {
        tool: "draft_status",
        args: { name: "draft-ietf-httpbis-cache-groups" },
      },
      {
        tool: "draft_authors",
        args: { name: "draft-ietf-httpbis-cache-groups" },
      },
      {
        tool: "review_record",
        args: { name: "draft-ietf-httpbis-cache-groups" },
      },
      {
        tool: "get_draft",
        args: { id: "draft-ietf-httpbis-cache-groups", section: "2" },
      },
    ],
    localSteps: [
      {
        tool: "draft_status",
        args: { name: "draft-ietf-httpbis-cache-groups" },
      },
      {
        tool: "draft_authors",
        args: { name: "draft-ietf-httpbis-cache-groups" },
      },
      {
        tool: "review_record",
        args: { name: "draft-ietf-httpbis-cache-groups" },
      },
      {
        tool: "get_draft",
        args: { name: "draft-ietf-httpbis-cache-groups", section: "2" },
      },
    ],
  },
];

const hybrid = new Client({ name: "bench-hybrid", version: "0.1.0" });
await hybrid.connect(new StreamableHTTPClientTransport(baseUrl, { fetch: timedFetch }));
const directTools = new Set((await hybrid.listTools()).tools.map((t) => t.name));
const hasCodeMode = directTools.has("execute");

async function callWorker(tool: string, args: Record<string, unknown>): Promise<CallResult> {
  if (directTools.has(tool)) return callTool(hybrid, tool, args, true);
  return callTool(
    hybrid,
    "execute",
    { code: `async () => ietf.call(${JSON.stringify(tool)}, ${JSON.stringify(args)})` },
    true,
  );
}

// Vary limit/lines slightly on --cold so every run misses caches.default on queryable tools.
function bustArgs(args: Record<string, unknown>, run: number): Record<string, unknown> {
  if (!cold) return args;
  if (typeof args.limit === "number") return { ...args, limit: args.limit + run + 1 };
  if (typeof args.lines === "number") return { ...args, lines: args.lines + run + 1 };
  if ("query" in args) return { ...args, limit: 10 + run + 1 };
  return args;
}

let local: Client | undefined;
if (localBin) {
  local = new Client({ name: "bench-local", version: "0.1.0" });
  await local.connect(new StdioClientTransport({ command: localBin, args: [], stderr: "pipe" }));
}

console.log(
  `Benchmarking ${baseUrl.href} (codeMode=${hasCodeMode}, runs=${runs}${cold ? ", cold=true" : ""})` +
    (localBin ? ` vs ${localBin}` : " (ietf-llm skipped)"),
);
console.log(
  `\n=== Single-tool calls (${cold ? "cold runs" : "cold -> warm"} ms, srv=Server-Timing) ===`,
);

const singleOut: unknown[] = [];
for (const c of CASES) {
  const wRuns: CallResult[] = [];
  const lRuns: CallResult[] = [];
  for (let i = 0; i < runs; i++) {
    wRuns.push(await callWorker(c.worker.tool, bustArgs(c.worker.args, i)));
    if (local) lRuns.push(await callTool(local, c.local.tool, c.local.args));
  }
  const wFirst = wRuns[0];
  const wWarm = wRuns[wRuns.length - 1];
  const lWarm = lRuns[lRuns.length - 1];
  const wStatus = !wWarm.ok ? "ERR" : wWarm.truncated ? "CAP" : "OK ";
  const srv = wWarm.serverMs !== null ? `srv=${String(wWarm.serverMs).padStart(4)}ms` : "         ";
  const via = directTools.has(c.worker.tool) ? "dir" : "exe";
  let line = `${c.id.padEnd(25)} | worker(${via}): ${wStatus} ${String(wFirst.ms).padStart(4)}->${String(wWarm.ms).padStart(4)}ms ${srv} ${String(wWarm.chars).padStart(6)}ch`;
  if (lWarm) {
    line += ` | local: ${lWarm.ok ? "OK " : "ERR"} ${String(lRuns[0].ms).padStart(4)}->${String(lWarm.ms).padStart(4)}ms ${String(lWarm.chars).padStart(6)}ch`;
  }
  console.log(line);
  singleOut.push({ id: c.id, via, worker: wRuns, local: lRuns });
}

console.log("\n=== Multi-step workflows: Code Mode execute (1 RTT) vs sequential calls ===");
const workflowOut: unknown[] = [];
for (const wf of WORKFLOWS) {
  const codeRes = hasCodeMode
    ? await callTool(hybrid, "execute", { code: wf.code }, true)
    : undefined;
  let seqMs = 0,
    seqChars = 0,
    seqOk = true;
  for (const s of wf.classicSteps) {
    const r = await callWorker(s.tool, s.args);
    seqMs += r.ms;
    seqChars += r.chars;
    if (!r.ok) seqOk = false;
  }
  let localMs = 0,
    localChars = 0,
    localOk = true;
  if (local) {
    for (const s of wf.localSteps) {
      const r = await callTool(local, s.tool, s.args);
      localMs += r.ms;
      localChars += r.chars;
      if (!r.ok) localOk = false;
    }
  }
  let line = `${wf.id.padEnd(28)}`;
  if (codeRes)
    line += ` | code-mode: ${codeRes.ok ? "OK " : "ERR"} ${String(codeRes.ms).padStart(4)}ms ${String(codeRes.chars).padStart(5)}ch`;
  line += ` | worker-seq: ${seqOk ? "OK " : "ERR"} ${String(seqMs).padStart(4)}ms ${String(seqChars).padStart(6)}ch`;
  if (local)
    line += ` | local-seq: ${localOk ? "OK " : "ERR"} ${String(localMs).padStart(4)}ms ${String(localChars).padStart(6)}ch`;
  console.log(line);
  workflowOut.push({
    id: wf.id,
    codeMode: codeRes,
    workerSeq: { ok: seqOk, ms: seqMs, chars: seqChars },
    ...(local ? { localSeq: { ok: localOk, ms: localMs, chars: localChars } } : {}),
  });
}

if (jsonOut) {
  await writeFile(
    jsonOut,
    JSON.stringify(
      {
        target: baseUrl.href,
        localBin: localBin ?? null,
        runs,
        cold,
        single: singleOut,
        workflows: workflowOut,
      },
      null,
      2,
    ),
  );
  console.log(`\nSaved JSON report to ${jsonOut}`);
}

await hybrid.close();
await local?.close();
