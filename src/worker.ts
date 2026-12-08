import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { RpcTarget } from "cloudflare:workers";
import { z } from "zod";
import { mcpInstructions, publicError, UserError } from "./domain";
import type { EvalOutcome } from "./eval-worker";
import { corpusClient, type Env } from "./env";
import { finalize, HTML_CSP, isOperator, problemResponse, readBoundedBody } from "./http";
import { definitions, discover, invoke, type Definition } from "./tools";
import { COPY_JS, LANDING_CSS, LANDING_HTML, LANDING_MD } from "./landing";
import { OG_PNG_BASE64 } from "./og";
import skills from "./skills.json";
export { Corpus } from "./corpus";
export { SharedFetch } from "./fetch";

class HostBridge extends RpcTarget {
  constructor(private readonly fn: (name: unknown, args: unknown) => Promise<unknown>) {
    super();
  }
  call(name: unknown, args: unknown) {
    return this.fn(name, args);
  }
}

declare const __BUILD_TIME__: string | undefined;

const LAST_MODIFIED =
  typeof __BUILD_TIME__ === "string" ? __BUILD_TIME__ : new Date().toUTCString();
const LAST_MODIFIED_MS = Math.floor(Date.parse(LAST_MODIFIED) / 1000) * 1000;
const LANDING_BYTES = new TextEncoder().encode(LANDING_HTML);
const LANDING_MD_BYTES = new TextEncoder().encode(LANDING_MD);
const STYLE_BYTES = new TextEncoder().encode(LANDING_CSS);
const OG_BYTES = Uint8Array.from(atob(OG_PNG_BASE64), (c) => c.charCodeAt(0));
function fnvEtag(bytes: Uint8Array): string {
  let h = 0x811c9dc5;
  for (const b of bytes) h = Math.imul(h ^ b, 0x01000193);
  return `"${(h >>> 0).toString(16).padStart(8, "0")}-${bytes.byteLength}"`;
}
const LANDING_ETAG = fnvEtag(LANDING_BYTES);
const LANDING_MD_ETAG = fnvEtag(LANDING_MD_BYTES);
const STYLE_ETAG = fnvEtag(STYLE_BYTES);
const COPY_BYTES = new TextEncoder().encode(COPY_JS);
const COPY_ETAG = fnvEtag(COPY_BYTES);
const OG_ETAG = fnvEtag(OG_BYTES);

function acceptsMarkdown(request: Request): boolean {
  const accept = request.headers.get("accept") ?? "";
  return accept.split(",").some((part) => {
    const [media, ...params] = part.trim().toLowerCase().split(";");
    if (media.trim() !== "text/markdown") return false;
    const q = params.map((p) => /^q\s*=\s*([\d.]+)$/.exec(p.trim())?.[1]).find(Boolean);
    return q === undefined || Number(q) > 0;
  });
}
const HEALTH_BYTES = new TextEncoder().encode(
  JSON.stringify({ status: "ok", service: "ietf-mcp-worker" }),
);

const DIRECT_IN_CODE_MODE = [
  "list_corpora",
  "overview",
  "find_efforts",
  "search_corpus",
  "grep_corpus",
  "read_file_section",
  "read_digest",
  "get_draft",
  "draft_status",
  "get_rfc_info",
  "search_rfcs",
  "get_group_info",
  "meeting_agenda",
  "format_ietf_comments",
  "gather_status",
  "start_gather",
  "read_ietf_interpretation_norms",
  "read_ietf_participation_norms",
  "read_skill",
] as const;

const MCP_CACHE_TTL: Record<string, number> = {
  "tools/list": 3_600_000,
  "prompts/list": 86_400_000,
  "resources/list": 86_400_000,
  "resources/templates/list": 86_400_000,
  "resources/read": 86_400_000,
};

async function withMcpCaching(
  requestBody: Uint8Array | undefined,
  response: Response,
  operator: boolean,
): Promise<Response> {
  if (
    !requestBody ||
    response.status !== 200 ||
    !(response.headers.get("content-type") ?? "").includes("application/json")
  )
    return response;
  let reqJson: unknown;
  try {
    reqJson = JSON.parse(new TextDecoder().decode(requestBody));
  } catch {
    return response;
  }
  const reqs = Array.isArray(reqJson) ? reqJson : [reqJson];
  const methodsById = new Map<string | number, string>();
  for (const r of reqs) {
    if (
      r &&
      typeof r === "object" &&
      "method" in r &&
      "id" in r &&
      typeof r.method === "string" &&
      (typeof r.id === "string" || typeof r.id === "number") &&
      Object.hasOwn(MCP_CACHE_TTL, r.method)
    )
      methodsById.set(r.id, r.method);
  }
  if (!methodsById.size) return response;
  const resJson = (await response.json()) as unknown;
  const apply = (msg: unknown) => {
    if (!msg || typeof msg !== "object" || !("id" in msg) || !("result" in msg)) return msg;
    const m = msg as {
      id: string | number;
      result?: Record<string, unknown>;
    };
    const method = methodsById.get(m.id);
    if (
      !method ||
      !m.result ||
      typeof m.result !== "object" ||
      m.result.resultType === "input_required"
    )
      return msg;
    const cacheScope = method === "tools/list" && operator ? "private" : "public";
    return {
      ...m,
      result: {
        ...m.result,
        ttlMs: MCP_CACHE_TTL[method],
        cacheScope,
      },
    };
  };
  const updated = Array.isArray(resJson) ? resJson.map(apply) : apply(resJson);
  const bytes = new TextEncoder().encode(JSON.stringify(updated));
  const headers = new Headers(response.headers);
  headers.set("Content-Type", "application/json");
  headers.set("Content-Length", String(bytes.byteLength));
  return new Response(bytes, { status: response.status, headers });
}

function isNotModified(request: Request, etag: string, lastModifiedMs: number): boolean {
  const inm = request.headers.get("if-none-match");
  if (inm !== null) {
    if (inm.trim() === "*") return true;
    return inm.split(",").some((tag) => tag.trim().replace(/^W\//, "") === etag);
  }
  const ims = request.headers.get("if-modified-since");
  if (ims !== null) {
    const since = Date.parse(ims);
    if (!Number.isNaN(since) && since >= lastModifiedMs) return true;
  }
  return false;
}

export function bounded(value: unknown, limit = 24000) {
  const excerptLimit = Math.max(1000, limit - 1000);
  const label = limit.toLocaleString("en-US");
  if (typeof value === "string")
    return value.length <= limit
      ? value
      : JSON.stringify({
          partial: true,
          reason: `Output exceeded ${label} characters; request a smaller line window (start/lines).`,
          excerpt: value.slice(0, excerptLimit),
        });
  const json = JSON.stringify(value ?? null);
  if (json.length <= limit) return value ?? null;
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>;
    if (Array.isArray(obj.items) && obj.items.length > 0) {
      let lo = 0;
      let hi = obj.items.length - 1;
      let best: Record<string, unknown> | undefined;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        const candidate: Record<string, unknown> = {
          ...obj,
          items: obj.items.slice(0, mid),
          partial: true,
          truncatedItems: obj.items.length - mid,
          reason: `Output exceeded ${label} characters; returned first ${mid} of ${obj.items.length} items (pass a smaller limit or narrower filters).`,
        };
        if (JSON.stringify(candidate).length <= limit) {
          best = candidate;
          lo = mid + 1;
        } else {
          hi = mid - 1;
        }
      }
      if (best) return best;
    }
  }
  return {
    partial: true,
    reason: `Output exceeded ${label} characters; select fewer fields or a smaller page in code.`,
    excerpt: json.slice(0, excerptLimit),
  };
}
const result = (value: unknown, limit = 24000) => {
  const out = bounded(value, limit);
  return {
    content: [
      {
        type: "text" as const,
        text: typeof out === "string" ? out : JSON.stringify(out),
      },
    ],
  };
};
function toolAnnotations(def: Definition) {
  const readOnly = def.readOnly ?? true;
  return {
    readOnlyHint: readOnly,
    destructiveHint: false,
    idempotentHint: readOnly,
    openWorldHint: def.openWorld ?? false,
  };
}

export async function mcp(request: Request, env: Env, operator: boolean, requestBody?: Uint8Array) {
  const defs = definitions(env, operator);
  const evalService = env.EVAL;
  const codeMode = Boolean(evalService);
  const server = new McpServer(
    {
      name: "ietf-mcp-worker",
      title: "IETF Research MCP",
      version: "0.2.0",
      description:
        "Shared IETF/IRTF research MCP server by Thibault Meunier — searches charters, drafts, RFCs, mailing lists, GitHub issues/PRs, and meeting records. Issues: https://github.com/thibmeu/ietf-mcp-worker/issues",
      websiteUrl: "https://github.com/thibmeu/ietf-mcp-worker",
    },
    { instructions: mcpInstructions(codeMode) },
  );
  const registerDirect = (name: string, def: Definition) =>
    server.registerTool(
      name,
      {
        description: def.description,
        inputSchema: def.schema as z.ZodObject,
        annotations: toolAnnotations(def),
      },
      async (args) => {
        try {
          return result(await invoke(defs, name, args));
        } catch (error) {
          return {
            ...result({ error: publicError(error, operator) }),
            isError: true,
          };
        }
      },
    );
  if (evalService) {
    server.registerTool(
      "search",
      {
        description:
          "Discover IETF operations and their input schemas by keyword. Empty query lists available operations.",
        inputSchema: z.object({ query: z.string().max(200).default("") }).strict(),
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
      },
      async ({ query }) => result(discover(defs, query)),
    );
    server.registerTool(
      "execute",
      {
        description:
          "Run an async JavaScript function in an isolated sandbox for multi-step joins, loops, filtering, or specialized operations discovered via search. Prefer the direct tools for single lookups. Only API: await ietf.call(operationName, args). Example: async () => { const p = await ietf.call('list_corpora', {}); return p.map(x => x.name); }. No network, filesystem, secrets or imports. At most 40 host calls, 10 seconds and 64,000 output characters.",
        inputSchema: z.object({ code: z.string().min(1).max(16000) }).strict(),
        annotations: {
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: false,
          openWorldHint: true,
        },
      },
      async ({ code }) => {
        let calls = 0;
        const callHost = async (name: unknown, args: unknown) => {
          const cost = name === "which_corpus" ? 10 : 1;
          if ((calls += cost) > 40) throw new UserError("Host call budget exhausted");
          if (typeof name !== "string") throw new UserError("Operation name must be a string");
          if (name === "search") {
            const parsed = z
              .object({ query: z.string().max(200).optional() })
              .strict()
              .parse(args ?? {});
            return discover(defs, parsed.query ?? "");
          }
          return invoke(defs, name, args);
        };
        const execution: EvalOutcome = await evalService.eval(code, new HostBridge(callHost));
        const logs = execution.logs?.length ? execution.logs : undefined;
        return execution.error
          ? {
              ...result(
                {
                  error: publicError(execution.error, operator),
                  ...(logs ? { logs } : {}),
                },
                64000,
              ),
              isError: true,
            }
          : result(logs ? { result: execution.result ?? null, logs } : execution.result, 64000);
      },
    );
    // Keep common single-lookup tools and static skills directly callable (edge-cacheable).
    for (const name of DIRECT_IN_CODE_MODE) if (defs[name]) registerDirect(name, defs[name]);
  } else {
    for (const [name, def] of Object.entries(defs)) registerDirect(name, def);
  }
  for (const [path, text] of Object.entries(skills)) {
    const mimeType = path.endsWith(".md") ? "text/markdown" : "text/plain";
    server.registerResource(
      path,
      `ietf-skill:///${path}`,
      {
        description: `Bundled IETF skill/reference: ${path}`,
        mimeType,
      },
      async (uri) => ({ contents: [{ uri: uri.href, mimeType, text }] }),
    );
    if (path.endsWith("/SKILL.md"))
      server.registerPrompt(
        path.split("/")[0],
        { description: `Use the ${path.split("/")[0]} skill` },
        async () => ({
          messages: [{ role: "user", content: { type: "text", text } }],
        }),
      );
  }
  server.registerPrompt(
    "ietf-comments",
    {
      description:
        "Review an Internet-Draft and emit Discuss/Comments/Nits in mnot/ietf-comments Markdown format",
    },
    async () => ({
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: [
              "Before writing a review, read read_skill('ietf-reviewing/SKILL.md') and read_ietf_participation_norms().",
              "Keep every point concise, direct, and actionable (state what the document says, why it matters, and what change or decision is needed; reference relevant RFCs/sections).",
              "Format the final review with format_ietf_comments (with verifyQuotes: true when quoting the draft) so it conforms to https://github.com/mnot/ietf-comments/blob/main/format.md (## Discuss, ## Comments, ## Nits) and can be validated at https://mnot.github.io/ietf-comments/ or filed directly as GitHub issues.",
            ].join("\n\n"),
          },
        },
      ],
    }),
  );
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });
  await server.connect(transport);
  try {
    return await withMcpCaching(requestBody, await transport.handleRequest(request), operator);
  } finally {
    await server.close();
  }
}

const DEFAULT_REFRESH_HOURS = 6;
const MAX_CONCURRENT_GATHERS = 6;

export default {
  async scheduled(_event: ScheduledController, env: Env, ctx: ExecutionContext) {
    ctx.waitUntil(
      (async () => {
        const all = await corpusClient(env, "_registry").list();
        const due: { item: (typeof all)[number]; lastMs: number }[] = [];
        let running = 0;
        for (const item of all) {
          try {
            const c = corpusClient(env, item.name);
            const hours =
              item.config.refreshHours ?? (item.name === "rfcs" ? 24 : DEFAULT_REFRESH_HOURS);
            const status = await c.status();
            if (status.job?.state === "running") {
              running++;
              continue;
            }
            const last = status.job?.finished ?? status.job?.started;
            const parsed = last ? Date.parse(last) : 0;
            const lastMs = Number.isFinite(parsed) ? parsed : 0;
            if (!lastMs || Date.now() - lastMs > hours * 3600_000) {
              due.push({ item, lastMs });
            } else if (env.VECTORS && env.EMBEDDINGS === "on") {
              await c.kickIndex();
            }
          } catch (error) {
            console.error(
              JSON.stringify({
                event: "scheduled_refresh_failed",
                corpus: item.name,
                error: String(error),
              }),
            );
          }
        }
        due.sort((a, b) => a.lastMs - b.lastMs);
        const startBudget = Math.max(0, MAX_CONCURRENT_GATHERS - running);
        for (let i = 0; i < due.length; i++) {
          const { item } = due[i];
          try {
            const c = corpusClient(env, item.name);
            if (i < startBudget) {
              await c.start(item.config);
            } else if (env.VECTORS && env.EMBEDDINGS === "on") {
              await c.kickIndex();
            }
          } catch (error) {
            console.error(
              JSON.stringify({
                event: "scheduled_refresh_failed",
                corpus: item.name,
                error: String(error),
              }),
            );
          }
        }
      })(),
    );
  },
  async fetch(request: Request, env: Env, ctx?: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const method = request.method;
    const isHead = method === "HEAD";
    if (url.protocol === "http:" && url.hostname !== "localhost" && url.hostname !== "127.0.0.1") {
      const target = new URL(url.href);
      target.protocol = "https:";
      // Never cache the HTTP -> HTTPS redirect: Workers Cache keys ignore scheme, so caching 301 would loop HTTPS.
      return finalize(new Response(null, { status: 301, headers: { Location: target.href } }), {
        https: false,
      });
    }
    if (url.pathname === "/health") {
      if (method === "OPTIONS")
        return finalize(new Response(null, { status: 204 }), {
          allow: "GET, HEAD, OPTIONS",
        });
      if (method !== "GET" && !isHead)
        return finalize(
          problemResponse(405, "GET or HEAD required.", url.pathname, {
            head: isHead,
          }),
          {
            allow: "GET, HEAD, OPTIONS",
          },
        );
      return finalize(
        new Response(isHead ? null : HEALTH_BYTES, {
          status: 200,
          headers: {
            "Content-Type": "application/json",
            "Content-Length": String(HEALTH_BYTES.byteLength),
          },
        }),
      );
    }
    const isMcp = url.pathname === "/mcp";
    if (!isMcp) {
      const md = url.pathname === "/" && acceptsMarkdown(request);
      const staticAsset =
        url.pathname === "/"
          ? md
            ? {
                bytes: LANDING_MD_BYTES,
                etag: LANDING_MD_ETAG,
                type: "text/markdown; charset=utf-8",
                csp: undefined,
                vary: "Accept",
              }
            : {
                bytes: LANDING_BYTES,
                etag: LANDING_ETAG,
                type: "text/html; charset=utf-8",
                csp: HTML_CSP,
                vary: "Accept",
              }
          : url.pathname === "/style.css"
            ? {
                bytes: STYLE_BYTES,
                etag: STYLE_ETAG,
                type: "text/css; charset=utf-8",
                csp: undefined,
                vary: undefined,
              }
            : url.pathname === "/copy.js"
              ? {
                  bytes: COPY_BYTES,
                  etag: COPY_ETAG,
                  type: "text/javascript; charset=utf-8",
                  csp: undefined,
                  vary: undefined,
                }
              : url.pathname === "/og.png"
                ? {
                    bytes: OG_BYTES,
                    etag: OG_ETAG,
                    type: "image/png",
                    csp: undefined,
                    vary: undefined,
                  }
                : undefined;
      if (!staticAsset)
        return finalize(
          problemResponse(404, "Resource not found.", url.pathname, {
            head: isHead,
          }),
        );
      if (method === "OPTIONS")
        return finalize(new Response(null, { status: 204 }), {
          allow: "GET, HEAD, OPTIONS",
        });
      if (method !== "GET" && !isHead)
        return finalize(
          problemResponse(405, "GET or HEAD required.", url.pathname, {
            head: isHead,
          }),
          {
            allow: "GET, HEAD, OPTIONS",
          },
        );
      const cache = "public, max-age=300, stale-while-revalidate=86400";
      const cdnCache = "public, max-age=3600, stale-while-revalidate=86400";
      const validators: Record<string, string> = {
        ETag: staticAsset.etag,
        "Last-Modified": LAST_MODIFIED,
        ...(staticAsset.vary ? { Vary: staticAsset.vary } : {}),
      };
      if (isNotModified(request, staticAsset.etag, LAST_MODIFIED_MS))
        return finalize(new Response(null, { status: 304, headers: validators }), {
          cache,
          cdnCache,
          csp: staticAsset.csp,
        });
      return finalize(
        new Response(isHead ? null : staticAsset.bytes, {
          status: 200,
          headers: {
            "Content-Type": staticAsset.type,
            "Content-Length": String(staticAsset.bytes.byteLength),
            ...validators,
          },
        }),
        {
          cache,
          cdnCache,
          csp: staticAsset.csp,
        },
      );
    }
    if (method === "OPTIONS")
      return finalize(new Response(null, { status: 204 }), {
        cors: true,
        allow: "POST, OPTIONS",
      });
    const operator = await isOperator(env, ctx);
    if (method !== "POST")
      return finalize(
        problemResponse(
          405,
          "This stateless MCP endpoint accepts POST requests only (no SSE GET stream).",
          url.pathname,
          { head: isHead },
        ),
        { cors: true, allow: "POST, OPTIONS" },
      );
    if (!operator) {
      const key = request.headers.get("CF-Connecting-IP") ?? "local";
      if (!(await env.RATE_LIMIT.limit({ key })).success) {
        return finalize(
          problemResponse(429, "Rate limit exceeded; retry after 60 seconds.", url.pathname, {
            headers: { "Retry-After": "60" },
            ext: { retryAfter: 60 },
          }),
          { cors: true },
        );
      }
    }
    const raw = await readBoundedBody(request, url.pathname, { cors: true });
    if (raw instanceof Response) return raw;
    request = new Request(request, { method: request.method, body: raw });
    try {
      const started = performance.now();
      const response = await mcp(request, env, operator, raw);
      const headers = new Headers(response.headers);
      headers.set("Server-Timing", `mcp;dur=${(performance.now() - started).toFixed(1)}`);
      return finalize(
        new Response(response.body, {
          status: response.status,
          statusText: response.statusText,
          headers,
        }),
        { cors: true },
      );
    } catch (error) {
      console.error(
        JSON.stringify({
          event: "request_failed",
          path: url.pathname,
          error: String(error),
        }),
      );
      const clientError =
        error instanceof z.ZodError || error instanceof UserError || error instanceof SyntaxError;
      const status = clientError ? 400 : 500;
      const detail = operator
        ? String(error)
        : clientError
          ? publicError(error, false)
          : "Request failed.";
      return finalize(problemResponse(status, detail, url.pathname), {
        cors: true,
      });
    }
  },
} satisfies ExportedHandler<Env>;
