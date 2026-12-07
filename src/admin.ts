import { corpusClient, type Env } from "./env";

const CF_GRAPHQL = "https://api.cloudflare.com/client/v4/graphql";
const SCRIPT_NAME = "ietf-mcp-worker";

type CfWorkerStatus = { status: string; requests: number; errors: number };
type CfDoUsage = {
  requests: number;
  errors: number;
  responseBytes: number;
  cpuTimeUs: number;
  memoryP50Bytes: number | null;
  memoryP99Bytes: number | null;
};
type CfAiModel = { model: string; requests: number; neurons: number };

export type CfAnalytics = {
  configured: boolean;
  error: string | null;
  workers: {
    requests: number;
    errors: number;
    subrequests: number;
    cpuP50Us: number | null;
    cpuP99Us: number | null;
    byStatus: CfWorkerStatus[];
  } | null;
  durableObjects: {
    requests: number;
    errors: number;
    cpuTimeUs: number;
    maxStoredBytes: number | null;
    byObjectId: Record<string, CfDoUsage>;
  } | null;
  ai: {
    requests: number;
    neurons: number;
    byModel: CfAiModel[];
  } | null;
};

export type CorpusAdminRow = {
  name: string;
  objectId: string;
  documents: number;
  indexed: number;
  eligible: number;
  routerSynced: boolean;
  dbBytes: number;
  published: string | null;
  jobState: string | null;
  jobPhase: string | null;
  jobCompleted: number;
  jobPending: number;
  jobDelta: boolean;
  jobError: string | null;
  requests: number | null;
  errors: number | null;
  cpuTimeUs: number | null;
  error?: string;
};

export type AdminReport = {
  generatedAt: string;
  windowDays: number;
  quotas: { kind: string; used: number; limit: number }[];
  vectorize: {
    vectorsCount: number | null;
    dimensions: number | null;
    error?: string;
  } | null;
  totals: {
    corpora: number;
    documents: number;
    indexed: number;
    eligible: number;
    dbBytes: number;
  };
  corpora: CorpusAdminRow[];
  cloudflare: CfAnalytics;
};

async function runGraphql(token: string, query: string, variables: Record<string, unknown>) {
  const res = await fetch(CF_GRAPHQL, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ query, variables }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error(`Cloudflare GraphQL returned ${res.status}`);
  return (await res.json()) as {
    data?: { viewer?: { accounts?: Record<string, unknown>[] } };
    errors?: { message?: string }[];
  };
}

const FULL_QUERY = `query ($accountTag: string!, $start: Time!, $end: Time!, $startDate: Date!, $endDate: Date!, $script: string!) {
  viewer {
    accounts(filter: { accountTag: $accountTag }) {
      workers: workersInvocationsAdaptive(limit: 100, filter: { scriptName: $script, datetime_geq: $start, datetime_leq: $end }) {
        sum { requests errors subrequests }
        quantiles { cpuTimeP50 cpuTimeP99 }
        dimensions { status }
      }
      doInv: durableObjectsInvocationsAdaptiveGroups(limit: 200, filter: { scriptName: $script, datetime_geq: $start, datetime_leq: $end }) {
        sum { requests errors responseBodySize }
        dimensions { objectId }
      }
      doPer: durableObjectsPeriodicGroups(limit: 200, filter: { datetime_geq: $start, datetime_leq: $end }) {
        sum { cpuTime }
        quantiles { memoryUsageBytesP50 memoryUsageBytesP99 }
        dimensions { objectId }
      }
      doStore: durableObjectsStorageGroups(limit: 100, filter: { date_geq: $startDate, date_leq: $endDate }) {
        max { storedBytes }
      }
      ai: aiInferenceAdaptiveGroups(limit: 100, filter: { date_geq: $startDate, date_leq: $endDate }) {
        count
        sum { totalNeurons }
        dimensions { modelId }
      }
    }
  }
}`;

const FALLBACK_QUERY = `query ($accountTag: string!, $start: Time!, $end: Time!, $startDate: Date!, $endDate: Date!, $script: string!) {
  viewer {
    accounts(filter: { accountTag: $accountTag }) {
      workers: workersInvocationsAdaptive(limit: 100, filter: { scriptName: $script, datetime_geq: $start, datetime_leq: $end }) {
        sum { requests errors subrequests }
        quantiles { cpuTimeP50 cpuTimeP99 }
        dimensions { status }
      }
      doInv: durableObjectsInvocationsAdaptiveGroups(limit: 100, filter: { scriptName: $script, datetime_geq: $start, datetime_leq: $end }) {
        sum { requests errors responseBodySize }
      }
      doPer: durableObjectsPeriodicGroups(limit: 100, filter: { datetime_geq: $start, datetime_leq: $end }) {
        sum { cpuTime }
      }
      doStore: durableObjectsStorageGroups(limit: 100, filter: { date_geq: $startDate, date_leq: $endDate }) {
        max { storedBytes }
      }
      ai: aiInferenceAdaptiveGroups(limit: 100, filter: { date_geq: $startDate, date_leq: $endDate }) {
        count
        sum { totalNeurons }
        dimensions { modelId }
      }
    }
  }
}`;

async function fetchCfAnalytics(env: Env, days: number): Promise<CfAnalytics> {
  if (!env.CF_API_TOKEN || !env.CF_ACCOUNT_ID)
    return {
      configured: false,
      error: null,
      workers: null,
      durableObjects: null,
      ai: null,
    };
  const now = new Date();
  const start = new Date(now.getTime() - days * 86400_000);
  const vars = {
    accountTag: env.CF_ACCOUNT_ID,
    start: start.toISOString(),
    end: now.toISOString(),
    startDate: start.toISOString().slice(0, 10),
    endDate: now.toISOString().slice(0, 10),
    script: SCRIPT_NAME,
  };
  let error: string | null = null;
  try {
    let body = await runGraphql(env.CF_API_TOKEN, FULL_QUERY, vars);
    if (body.errors?.length && !body.data?.viewer?.accounts?.length) {
      error = body.errors
        .map((e) => e.message)
        .filter(Boolean)
        .join("; ");
      body = await runGraphql(env.CF_API_TOKEN, FALLBACK_QUERY, vars);
    }
    const acct = body.data?.viewer?.accounts?.[0] as Record<string, any[]> | undefined;
    if (!acct) {
      return {
        configured: true,
        error:
          body.errors
            ?.map((e) => e.message)
            .filter(Boolean)
            .join("; ") || "No account data returned by Cloudflare GraphQL",
        workers: null,
        durableObjects: null,
        ai: null,
      };
    }
    if (body.errors?.length)
      error = body.errors
        .map((e) => e.message)
        .filter(Boolean)
        .join("; ");

    const wRows = acct.workers ?? [];
    const byStatus = new Map<string, CfWorkerStatus>();
    let wReq = 0,
      wErr = 0,
      wSub = 0,
      p50Max: number | null = null,
      p99Max: number | null = null;
    for (const r of wRows) {
      const req = Number(r.sum?.requests ?? 0);
      const err = Number(r.sum?.errors ?? 0);
      const sub = Number(r.sum?.subrequests ?? 0);
      wReq += req;
      wErr += err;
      wSub += sub;
      if (typeof r.quantiles?.cpuTimeP50 === "number")
        p50Max = Math.max(p50Max ?? 0, r.quantiles.cpuTimeP50);
      if (typeof r.quantiles?.cpuTimeP99 === "number")
        p99Max = Math.max(p99Max ?? 0, r.quantiles.cpuTimeP99);
      const status = String(r.dimensions?.status ?? "unknown");
      const cur = byStatus.get(status) ?? { status, requests: 0, errors: 0 };
      cur.requests += req;
      cur.errors += err;
      byStatus.set(status, cur);
    }

    const byObjectId: Record<string, CfDoUsage> = {};
    let doReq = 0,
      doErr = 0,
      doCpu = 0;
    for (const r of acct.doInv ?? []) {
      const req = Number(r.sum?.requests ?? 0);
      const err = Number(r.sum?.errors ?? 0);
      const bytes = Number(r.sum?.responseBodySize ?? 0);
      doReq += req;
      doErr += err;
      const oid = r.dimensions?.objectId;
      if (typeof oid === "string" && oid) {
        const cur = (byObjectId[oid] ??= {
          requests: 0,
          errors: 0,
          responseBytes: 0,
          cpuTimeUs: 0,
          memoryP50Bytes: null,
          memoryP99Bytes: null,
        });
        cur.requests += req;
        cur.errors += err;
        cur.responseBytes += bytes;
      }
    }
    for (const r of acct.doPer ?? []) {
      const cpu = Number(r.sum?.cpuTime ?? 0);
      doCpu += cpu;
      const oid = r.dimensions?.objectId;
      if (typeof oid === "string" && oid) {
        const cur = (byObjectId[oid] ??= {
          requests: 0,
          errors: 0,
          responseBytes: 0,
          cpuTimeUs: 0,
          memoryP50Bytes: null,
          memoryP99Bytes: null,
        });
        cur.cpuTimeUs += cpu;
        if (typeof r.quantiles?.memoryUsageBytesP50 === "number")
          cur.memoryP50Bytes = Math.max(cur.memoryP50Bytes ?? 0, r.quantiles.memoryUsageBytesP50);
        if (typeof r.quantiles?.memoryUsageBytesP99 === "number")
          cur.memoryP99Bytes = Math.max(cur.memoryP99Bytes ?? 0, r.quantiles.memoryUsageBytesP99);
      }
    }
    let maxStoredBytes: number | null = null;
    for (const r of acct.doStore ?? []) {
      if (typeof r.max?.storedBytes === "number")
        maxStoredBytes = Math.max(maxStoredBytes ?? 0, r.max.storedBytes);
    }

    const aiByModel = new Map<string, CfAiModel>();
    let aiReq = 0,
      aiNeurons = 0;
    for (const r of acct.ai ?? []) {
      const count = Number(r.count ?? 0);
      const neurons = Number(r.sum?.totalNeurons ?? 0);
      const model = String(r.dimensions?.modelId ?? r.dimensions?.model ?? "unknown");
      aiReq += count;
      aiNeurons += neurons;
      const cur = aiByModel.get(model) ?? { model, requests: 0, neurons: 0 };
      cur.requests += count;
      cur.neurons += neurons;
      aiByModel.set(model, cur);
    }

    return {
      configured: true,
      error,
      workers: {
        requests: wReq,
        errors: wErr,
        subrequests: wSub,
        cpuP50Us: p50Max,
        cpuP99Us: p99Max,
        byStatus: [...byStatus.values()].sort((a, b) => b.requests - a.requests),
      },
      durableObjects: {
        requests: doReq,
        errors: doErr,
        cpuTimeUs: doCpu,
        maxStoredBytes,
        byObjectId,
      },
      ai: {
        requests: aiReq,
        neurons: aiNeurons,
        byModel: [...aiByModel.values()].sort((a, b) => b.neurons - a.neurons),
      },
    };
  } catch (err) {
    return {
      configured: true,
      error: String(err),
      workers: null,
      durableObjects: null,
      ai: null,
    };
  }
}

export async function adminReport(env: Env, daysInput = 7): Promise<AdminReport> {
  const windowDays = daysInput === 1 || daysInput === 30 ? daysInput : 7;
  const registry = corpusClient(env, "_registry");
  const [listed, quotaRows, vectorize, cloudflare] = await Promise.all([
    registry.list(),
    registry.quotas(),
    env.VECTORS
      ? env.VECTORS.describe()
          .then((d) => {
            const info = d as unknown as {
              vectorsCount?: number;
              vectorCount?: number;
              dimensions?: number;
              config?: { dimensions?: number };
            };
            return {
              vectorsCount: info.vectorsCount ?? info.vectorCount ?? null,
              dimensions: info.dimensions ?? info.config?.dimensions ?? null,
            };
          })
          .catch((e) => ({
            vectorsCount: null,
            dimensions: null,
            error: String(e),
          }))
      : Promise.resolve(null),
    fetchCfAnalytics(env, windowDays),
  ]);

  const byKind = new Map(quotaRows.map((q) => [q.kind, q.used]));
  const quotas = [
    {
      kind: "gather",
      used: byKind.get("gather") ?? 0,
      limit: Number(env.DAILY_GATHERS ?? "20"),
    },
    {
      kind: "summary",
      used: byKind.get("summary") ?? 0,
      limit: Number(env.DAILY_SUMMARIES ?? "200"),
    },
  ];

  const byObjectId = cloudflare.durableObjects?.byObjectId ?? {};
  const hasPerObject = Object.keys(byObjectId).length > 0;
  const corpora: CorpusAdminRow[] = await Promise.all(
    listed.map(async (entry) => {
      const objectId = env.CORPUS.idFromName(entry.name).toString();
      const doMetric = byObjectId[objectId];
      try {
        const s = await corpusClient(env, entry.name).stats();
        return {
          name: entry.name,
          objectId,
          documents: s.documents,
          indexed: s.indexing.indexed,
          eligible: s.indexing.eligible,
          routerSynced: s.routerSynced,
          dbBytes: s.dbBytes,
          published: s.published,
          jobState: s.jobState,
          jobPhase: s.jobPhase,
          jobCompleted: s.jobCompleted,
          jobPending: s.jobPending,
          jobDelta: s.jobDelta,
          jobError: s.jobError,
          requests: hasPerObject ? (doMetric?.requests ?? 0) : null,
          errors: hasPerObject ? (doMetric?.errors ?? 0) : null,
          cpuTimeUs: hasPerObject ? (doMetric?.cpuTimeUs ?? 0) : null,
        };
      } catch (err) {
        return {
          name: entry.name,
          objectId,
          documents: 0,
          indexed: 0,
          eligible: 0,
          routerSynced: false,
          dbBytes: 0,
          published: null,
          jobState: null,
          jobPhase: null,
          jobCompleted: 0,
          jobPending: 0,
          jobDelta: false,
          jobError: null,
          requests: hasPerObject ? (doMetric?.requests ?? 0) : null,
          errors: hasPerObject ? (doMetric?.errors ?? 0) : null,
          cpuTimeUs: hasPerObject ? (doMetric?.cpuTimeUs ?? 0) : null,
          error: String(err),
        };
      }
    }),
  );
  corpora.sort(
    (a, b) =>
      (b.jobState === "running" ? 1 : 0) - (a.jobState === "running" ? 1 : 0) ||
      (b.requests ?? 0) - (a.requests ?? 0) ||
      b.dbBytes - a.dbBytes,
  );

  const totals = corpora.reduce(
    (acc, c) => ({
      corpora: acc.corpora + 1,
      documents: acc.documents + c.documents,
      indexed: acc.indexed + c.indexed,
      eligible: acc.eligible + c.eligible,
      dbBytes: acc.dbBytes + c.dbBytes,
    }),
    { corpora: 0, documents: 0, indexed: 0, eligible: 0, dbBytes: 0 },
  );

  return {
    generatedAt: new Date().toISOString(),
    windowDays,
    quotas,
    vectorize,
    totals,
    corpora,
    cloudflare,
  };
}

const esc = (s: unknown) =>
  String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");

function fmtBytes(n: number | null | undefined): string {
  if (n === null || n === undefined) return "—";
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function fmtMs(us: number | null | undefined): string {
  if (us === null || us === undefined) return "—";
  return `${(us / 1000).toFixed(1)} ms`;
}

const fmtNum = (n: number | null | undefined) =>
  n === null || n === undefined ? "—" : n.toLocaleString("en-US");

function fmtState(c: CorpusAdminRow): string {
  if (c.error) return "err";
  if (c.jobState === "running") {
    const total = c.jobCompleted + c.jobPending;
    const prefix = c.jobDelta ? "Δ " : "";
    const phase = c.jobPhase ? ` · ${c.jobPhase}` : "";
    return total > 0
      ? `${prefix}running ${c.jobCompleted}/${total}${phase}`
      : `${prefix}running${phase}`;
  }
  return c.jobState ?? "—";
}

export function renderAdminHtml(r: AdminReport, opts: { notice?: string } = {}): string {
  const cf = r.cloudflare;
  const runningCount = r.corpora.filter((c) => c.jobState === "running").length;
  const routerCount = r.corpora.filter((c) => c.routerSynced).length;
  const windowLinks = [1, 7, 30]
    .map((d) =>
      d === r.windowDays ? `<strong>${d}d</strong>` : `<a href="/admin?days=${d}">${d}d</a>`,
    )
    .join(" &middot; ");

  const cfSection = !cf.configured
    ? `<p class="muted">Cloudflare GraphQL Analytics not configured. Set read-only secrets <code>CF_ACCOUNT_ID</code> and <code>CF_API_TOKEN</code> (Account Analytics: Read) via <code>wrangler secret put</code> to populate request, CPU, DO, and Workers AI metrics.</p>`
    : `${cf.error ? `<p class="muted">GraphQL note: ${esc(cf.error)}</p>` : ""}
<table>
  <thead><tr><th>Service</th><th>Requests</th><th>Errors</th><th>Resource</th></tr></thead>
  <tbody>
    <tr>
      <td>Worker (<code>${SCRIPT_NAME}</code>)</td>
      <td>${fmtNum(cf.workers?.requests)}</td>
      <td>${fmtNum(cf.workers?.errors)}</td>
      <td>subreq ${fmtNum(cf.workers?.subrequests)} &middot; CPU p50 ${fmtMs(cf.workers?.cpuP50Us)} / p99 ${fmtMs(cf.workers?.cpuP99Us)}</td>
    </tr>
    <tr>
      <td>Durable Objects</td>
      <td>${fmtNum(cf.durableObjects?.requests)}</td>
      <td>${fmtNum(cf.durableObjects?.errors)}</td>
      <td>CPU ${fmtMs(cf.durableObjects?.cpuTimeUs)} &middot; max stored ${fmtBytes(cf.durableObjects?.maxStoredBytes)}</td>
    </tr>
    <tr>
      <td>Workers AI</td>
      <td>${fmtNum(cf.ai?.requests)}</td>
      <td>—</td>
      <td>${fmtNum(cf.ai?.neurons)} neurons</td>
    </tr>
  </tbody>
</table>
${
  cf.ai?.byModel.length
    ? `<table><thead><tr><th>AI Model</th><th>Requests</th><th>Neurons</th></tr></thead><tbody>${cf.ai.byModel
        .map(
          (m) =>
            `<tr><td><code>${esc(m.model)}</code></td><td>${fmtNum(m.requests)}</td><td>${fmtNum(m.neurons)}</td></tr>`,
        )
        .join("")}</tbody></table>`
    : ""
}`;

  const corpusRows = r.corpora
    .map((c) => {
      const isRunning = c.jobState === "running";
      const stateTitle = c.jobError ? ` title="${esc(c.jobError)}"` : "";
      const action = isRunning
        ? `<form method="POST" action="/admin/stop" class="inline-form"><input type="hidden" name="corpus" value="${esc(c.name)}"><input type="hidden" name="days" value="${r.windowDays}"><button type="submit" class="btn-sm">Stop</button></form>`
        : `<form method="POST" action="/admin/gather" class="inline-form"><input type="hidden" name="corpus" value="${esc(c.name)}"><input type="hidden" name="days" value="${r.windowDays}"><button type="submit" class="btn-sm">Gather</button></form>`;
      return `<tr>
      <td><code>${esc(c.name)}</code></td>
      <td>${fmtNum(c.documents)}</td>
      <td class="nowrap">${fmtNum(c.indexed)}/${fmtNum(c.eligible)}${c.routerSynced ? " ✓" : ""}</td>
      <td class="nowrap">${fmtBytes(c.dbBytes)}</td>
      <td>${fmtNum(c.requests)}</td>
      <td class="nowrap">${fmtMs(c.cpuTimeUs)}</td>
      <td class="nowrap"${stateTitle}>${esc(fmtState(c))}</td>
      <td class="nowrap">${esc(c.published ? c.published.slice(0, 16).replace("T", " ") : "—")}</td>
      <td class="nowrap">${action}</td>
    </tr>`;
    })
    .join("");

  const quotaRows = r.quotas
    .map(
      (q) =>
        `<tr><td><code>${esc(q.kind)}</code></td><td>${fmtNum(q.used)} / ${fmtNum(q.limit)}</td></tr>`,
    )
    .join("");

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  ${runningCount > 0 ? '<meta http-equiv="refresh" content="5">' : ""}
  <title>IETF MCP — Admin</title>
  <link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=JetBrains+Mono:ital,wght@0,500;0,600;0,700;0,800;1,500&amp;display=swap">
  <link rel="stylesheet" href="/style.css">
</head>
<body class="wide">
<table class="header">
  <tr>
    <td colspan="2" rowspan="2" class="width-auto">
      <h1 class="title">IETF MCP Admin</h1>
      <span class="subtitle">Resource usage &amp; Cloudflare analytics</span>
    </td>
    <th>Window</th>
    <td class="width-min nowrap">${windowLinks}</td>
  </tr>
  <tr>
    <th>Snapshot</th>
    <td class="width-min nowrap">${esc(r.generatedAt.slice(0, 19).replace("T", " "))}Z</td>
  </tr>
  <tr>
    <th class="width-min">Links</th>
    <td class="width-auto"><a href="/">Home</a> &middot; <a href="/admin/analytics?days=${r.windowDays}">JSON</a> &middot; <a href="/admin?days=${r.windowDays}">Refresh</a></td>
    <th class="width-min">Vectorize</th>
    <td class="nowrap">${r.vectorize?.vectorsCount != null ? `${fmtNum(r.vectorize.vectorsCount)} vec (${r.vectorize.dimensions ?? 384}d)` : "—"}</td>
  </tr>
</table>

${opts.notice ? `<p class="notice">${esc(opts.notice)}</p>` : ""}
${runningCount > 0 ? `<p class="muted">${runningCount} gather${runningCount === 1 ? "" : "s"} running &middot; auto-refreshing every 5s.</p>` : ""}

<h2>Cloudflare Analytics (${r.windowDays}d)</h2>
${cfSection}

<h2>Corpora (${r.totals.corpora} &middot; ${fmtNum(r.totals.documents)} docs &middot; ${fmtBytes(r.totals.dbBytes)} &middot; _router ${routerCount}/${r.totals.corpora})</h2>
<div class="admin-bar">
  <form method="POST" action="/admin/gather" class="inline-form">
    <input type="hidden" name="days" value="${r.windowDays}">
    <input type="text" name="corpus" placeholder="group acronym (e.g. webbotauth, jmap)" required pattern="[a-z0-9][a-z0-9._-]{0,99}">
    <label><input type="checkbox" name="full" value="1"> full</label>
    <button type="submit">Start gather</button>
  </form>
  <form method="POST" action="/admin/index" class="inline-form">
    <input type="hidden" name="days" value="${r.windowDays}">
    <button type="submit">Sync _router &amp; index all</button>
  </form>
</div>
<table>
  <thead>
    <tr><th>Corpus</th><th>Docs</th><th title="Indexed / eligible docs; ✓ = _router synced">Indexed</th><th>SQLite</th><th>DO Req</th><th>DO CPU</th><th>State / Progress</th><th>Published (UTC)</th><th>Action</th></tr>
  </thead>
  <tbody>
    ${corpusRows || '<tr><td colspan="9" class="muted">No corpora registered yet.</td></tr>'}
  </tbody>
</table>

<h2>Daily Shared Quotas (UTC)</h2>
<table>
  <thead><tr><th>Budget</th><th>Used / Limit</th></tr></thead>
  <tbody>${quotaRows}</tbody>
</table>

<footer>
  <p>Protected by Cloudflare Access &middot; Data from Cloudflare GraphQL Analytics + DO SQLite</p>
</footer>
</body>
</html>
`;
}
