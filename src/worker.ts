import { timingSafeEqual } from "node:crypto";
import { DynamicWorkerExecutor } from "@cloudflare/codemode";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { z } from "zod";
import { grounding } from "./domain";
import { corpusClient, type Env } from "./env";
import { definitions, discover, invoke } from "./tools";
import skills from "./skills.json";
export { Corpus } from "./corpus";
export { SharedFetch } from "./fetch";

export function bounded(value: unknown) {
  const json = JSON.stringify(value ?? null);
  return json.length <= 24000
    ? (value ?? null)
    : {
        partial: true,
        reason:
          "Output exceeded 24,000 characters; select fewer fields or a smaller page in code.",
        excerpt: json.slice(0, 23000),
      };
}
const result = (value: unknown) => ({
  content: [{ type: "text" as const, text: JSON.stringify(bounded(value)) }],
});

async function authorized(request: Request, env: Env) {
  if (!env.ADMIN_TOKEN) return false;
  const value = request.headers.get("authorization") ?? "";
  const encoder = new TextEncoder();
  const actual = await crypto.subtle.digest("SHA-256", encoder.encode(value));
  const expected = await crypto.subtle.digest(
    "SHA-256",
    encoder.encode(`Bearer ${env.ADMIN_TOKEN}`),
  );
  return timingSafeEqual(new Uint8Array(actual), new Uint8Array(expected));
}
export async function mcp(request: Request, env: Env, operator: boolean) {
  const defs = definitions(env, operator);
  const server = new McpServer(
    { name: "ietf-mcp-worker", version: "0.1.0" },
    {
      instructions: `${grounding}\n${env.LOADER ? "Code mode is the default. Discover operations with search, then execute JavaScript against ietf.call(name,args)." : "This preview provides direct tools. Code execution is unavailable without Worker Loader."} Return only the evidence needed. All corpora and refresh jobs are shared. Every paginated result must be checked for nextOffset or next. Use read_skill to discover the bundled reviewing, interpreting, contributing, and HTTP skills.`,
    },
  );
  server.registerTool(
    "search",
    {
      description:
        "Discover IETF operations and their input schemas by keyword. Empty query lists available operations.",
      inputSchema: { query: z.string().max(200).default("") },
    },
    async ({ query }) => result(discover(defs, query)),
  );
  const workerLoader = env.LOADER;
  if (workerLoader)
    server.registerTool(
      "execute",
      {
        description:
          "Run an async JavaScript function in an isolated Worker. Only API: await ietf.call(operationName, args). Discover schemas with search. Example: async () => { const p = await ietf.call('list_corpora', {}); return p.map(x => x.name); }. No network, filesystem, secrets or imports. At most 40 host calls, 10 seconds and 24,000 output characters. Filter and aggregate before returning.",
        inputSchema: { code: z.string().min(1).max(16000) },
      },
      async ({ code }) => {
        const daily = Number(env.DAILY_EXECUTIONS ?? "100");
        if (
          !Number.isSafeInteger(daily) ||
          daily < 1 ||
          !(await corpusClient(env, "_registry").reserveExecution(daily))
        )
          return {
            ...result({
              error:
                "Daily shared code-execution budget reached. Ordinary read tools remain available at /mcp/classic.",
            }),
            isError: true,
          };
        let calls = 0;
        const limits = { cpuMs: 100, subRequests: 50 };
        const loader: WorkerLoader = {
          load: (code) => workerLoader.load({ ...code, limits }),
          get: (name, getCode) =>
            workerLoader.get(name, async () => ({
              ...(await getCode()),
              limits,
            })),
        };
        const executor = new DynamicWorkerExecutor({
          loader,
          timeout: 10000,
          globalOutbound: null,
        });
        const execution = await executor.execute(code, [
          {
            name: "ietf",
            fns: {
              call: async (name, args) => {
                if (++calls > 40) throw new Error("Host call budget exhausted");
                if (typeof name !== "string")
                  throw new Error("Operation name must be a string");
                return invoke(defs, name, args);
              },
            },
          },
        ]);
        return execution.error
          ? { ...result({ error: execution.error }), isError: true }
          : result(execution.result);
      },
    );
  if (!workerLoader || new URL(request.url).pathname.endsWith("/classic")) {
    for (const [name, def] of Object.entries(defs))
      server.registerTool(
        name,
        {
          description: def.description,
          inputSchema: def.schema as z.ZodObject,
        },
        async (args) => {
          try {
            return result(await invoke(defs, name, args));
          } catch (error) {
            return { ...result({ error: String(error) }), isError: true };
          }
        },
      );
  }
  for (const [path, text] of Object.entries(skills)) {
    server.registerResource(
      path,
      `ietf-skill:///${path}`,
      {
        description: `Bundled IETF skill/reference: ${path}`,
        mimeType: path.endsWith(".md") ? "text/markdown" : "text/plain",
      },
      async (uri) => ({ contents: [{ uri: uri.href, text }] }),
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
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });
  await server.connect(transport);
  try {
    return await transport.handleRequest(request);
  } finally {
    await server.close();
  }
}

export default {
  async scheduled(
    _event: ScheduledController,
    env: Env,
    ctx: ExecutionContext,
  ) {
    ctx.waitUntil(
      (async () => {
        const all = await corpusClient(env, "_registry").list();
        for (const item of all) {
          const hours = item.config.refreshHours;
          if (!hours) continue;
          const c = corpusClient(env, item.name),
            status = await c.status();
          if (status.job?.state === "running") continue;
          const last = status.job?.finished ?? status.job?.started;
          if (!last || Date.now() - Date.parse(last) > hours * 3600_000)
            await c.start(item.config);
        }
      })(),
    );
  },
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/health")
      return Response.json({ status: "ok", service: "ietf-mcp-worker" });
    if (
      !["/mcp", "/mcp/classic", "/admin/gather", "/admin/stop"].includes(
        url.pathname,
      )
    )
      return new Response("IETF MCP: connect at /mcp", {
        status: url.pathname === "/" ? 200 : 404,
      });
    const origin = request.headers.get("origin");
    if (origin && origin !== url.origin)
      return new Response("Origin not allowed", { status: 403 });
    const key = request.headers.get("CF-Connecting-IP") ?? "local";
    if (!(await env.RATE_LIMIT.limit({ key })).success)
      return new Response("Rate limit exceeded", {
        status: 429,
        headers: { "Retry-After": "60" },
      });
    const operator = await authorized(request, env);
    if (url.pathname.startsWith("/admin/") && !operator)
      return new Response("Operator token required", { status: 401 });
    if (request.method === "POST") {
      const reader = request.body?.getReader();
      if (!reader) return new Response("Body required", { status: 400 });
      const chunks: Uint8Array[] = [];
      let size = 0;
      while (true) {
        const part = await reader.read();
        if (part.done) break;
        size += part.value.byteLength;
        if (size > 64000) {
          await reader.cancel();
          return new Response("Request exceeds 64 KB", { status: 413 });
        }
        chunks.push(part.value);
      }
      const body = new Uint8Array(size);
      let offset = 0;
      for (const chunk of chunks) {
        body.set(chunk, offset);
        offset += chunk.length;
      }
      request = new Request(request, { body });
    }
    try {
      if (url.pathname.startsWith("/admin/")) {
        if (request.method !== "POST")
          return new Response("POST required", { status: 405 });
        const defs = definitions(env, true);
        return Response.json(
          await invoke(
            defs,
            url.pathname.endsWith("/gather") ? "start_gather" : "stop_gather",
            await request.json(),
          ),
        );
      }
      return await mcp(request, env, operator);
    } catch (error) {
      console.error(
        JSON.stringify({
          event: "request_failed",
          path: url.pathname,
          error: String(error),
        }),
      );
      return Response.json(
        operator
          ? { error: "Request failed", detail: String(error) }
          : { error: "Request failed" },
        { status: 400 },
      );
    }
  },
} satisfies ExportedHandler<Env>;
