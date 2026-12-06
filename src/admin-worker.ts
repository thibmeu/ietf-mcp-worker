import { z } from "zod";
import { adminReport, renderAdminHtml } from "./admin";
import { CorpusConfig, Name, publicError, UserError } from "./domain";
import { corpusClient, type Env } from "./env";

const HTML_CSP =
  "default-src 'none'; style-src 'self' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; frame-ancestors 'none'";

const PROBLEM_TITLES: Record<number, string> = {
  400: "Bad Request",
  401: "Unauthorized",
  403: "Forbidden",
  404: "Not Found",
  405: "Method Not Allowed",
  413: "Content Too Large",
  500: "Internal Server Error",
};

function finalize(
  response: Response,
  opts: { allow?: string; https?: boolean; csp?: string } = {},
): Response {
  const headers = new Headers(response.headers);
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("X-Frame-Options", "DENY");
  headers.set("Referrer-Policy", "no-referrer");
  headers.set("Content-Security-Policy", opts.csp ?? "default-src 'none'; frame-ancestors 'none'");
  if (opts.https !== false)
    headers.set("Strict-Transport-Security", "max-age=63072000; includeSubDomains");
  headers.set("Cache-Control", "no-store");
  if (opts.allow) headers.set("Allow", opts.allow);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function problem(
  status: number,
  detail: string,
  instance: string,
  opts: { head?: boolean; ext?: Record<string, unknown> } = {},
): Response {
  const bytes = new TextEncoder().encode(
    JSON.stringify({
      type: "about:blank",
      title: PROBLEM_TITLES[status] ?? "Error",
      status,
      detail,
      instance,
      ...opts.ext,
    }),
  );
  return new Response(opts.head ? null : bytes, {
    status,
    headers: {
      "Content-Type": "application/problem+json",
      "Content-Length": String(bytes.byteLength),
    },
  });
}

async function isOperator(env: Env, ctx?: ExecutionContext): Promise<boolean> {
  const access = ctx?.access;
  if (!access) return false;
  if (env.CF_ACCESS_AUD && access.aud !== env.CF_ACCESS_AUD) return false;
  try {
    const identity = await access.getIdentity();
    if (!identity) return false;
    if (identity.service_token_status === true) return true;
    if (!identity.email) return false;
    if (env.OPERATOR_EMAIL && identity.email.toLowerCase() !== env.OPERATOR_EMAIL.toLowerCase())
      return false;
    return true;
  } catch {
    return false;
  }
}

async function readJsonBody(request: Request, pathname: string): Promise<unknown | Response> {
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (Number.isFinite(declared) && declared > 64000)
    return finalize(problem(413, "Request exceeds 64 KB.", pathname, { ext: { maxBytes: 64000 } }));
  const reader = request.body?.getReader();
  if (!reader) return finalize(problem(400, "Request body required.", pathname));
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (true) {
    const part = await reader.read();
    if (part.done) break;
    size += part.value.byteLength;
    if (size > 64000) {
      await reader.cancel();
      return finalize(
        problem(413, "Request exceeds 64 KB.", pathname, { ext: { maxBytes: 64000 } }),
      );
    }
    chunks.push(part.value);
  }
  const buf = new Uint8Array(size);
  let off = 0;
  for (const c of chunks) {
    buf.set(c, off);
    off += c.length;
  }
  try {
    return JSON.parse(new TextDecoder().decode(buf));
  } catch {
    return finalize(problem(400, "Invalid JSON body.", pathname));
  }
}

const CorpusArg = z.object({ corpus: Name }).strict();

export default {
  async fetch(request: Request, env: Env, ctx?: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const method = request.method;
    const isHead = method === "HEAD";
    if (url.protocol === "http:" && url.hostname !== "localhost" && url.hostname !== "127.0.0.1") {
      const target = new URL(url.href);
      target.protocol = "https:";
      return finalize(new Response(null, { status: 301, headers: { Location: target.href } }), {
        https: false,
      });
    }
    const isDashboard =
      url.pathname === "/admin" ||
      url.pathname === "/admin/" ||
      url.pathname === "/admin/analytics";
    const op =
      url.pathname === "/admin/gather"
        ? "gather"
        : url.pathname === "/admin/stop"
          ? "stop"
          : url.pathname === "/admin/index"
            ? "index"
            : undefined;
    if (!isDashboard && !op)
      return finalize(problem(404, "Resource not found.", url.pathname, { head: isHead }));

    const origin = request.headers.get("origin");
    if (origin && origin !== url.origin)
      return finalize(problem(403, "Origin not allowed.", url.pathname, { head: isHead }));

    if (!(await isOperator(env, ctx))) {
      console.warn(
        JSON.stringify({
          event: "admin_unauthorized",
          hasCtxAccess: Boolean(ctx?.access),
          audMatch: Boolean(
            ctx?.access && (!env.CF_ACCESS_AUD || ctx.access.aud === env.CF_ACCESS_AUD),
          ),
        }),
      );
      return finalize(
        problem(401, "Cloudflare Access authentication required.", url.pathname, { head: isHead }),
      );
    }

    if (isDashboard) {
      if (method === "OPTIONS")
        return finalize(new Response(null, { status: 204 }), { allow: "GET, HEAD, OPTIONS" });
      if (method !== "GET" && !isHead)
        return finalize(problem(405, "GET required.", url.pathname, { head: isHead }), {
          allow: "GET, HEAD, OPTIONS",
        });
    } else {
      if (method === "OPTIONS")
        return finalize(new Response(null, { status: 204 }), { allow: "POST, OPTIONS" });
      if (method !== "POST")
        return finalize(problem(405, "POST required.", url.pathname, { head: isHead }), {
          allow: "POST, OPTIONS",
        });
    }

    try {
      if (isDashboard) {
        const days = Number(url.searchParams.get("days") ?? "7");
        const report = await adminReport(env, days);
        if (url.pathname === "/admin/analytics") {
          const bytes = new TextEncoder().encode(JSON.stringify(report));
          return finalize(
            new Response(isHead ? null : bytes, {
              status: 200,
              headers: {
                "Content-Type": "application/json",
                "Content-Length": String(bytes.byteLength),
              },
            }),
          );
        }
        const bytes = new TextEncoder().encode(renderAdminHtml(report));
        return finalize(
          new Response(isHead ? null : bytes, {
            status: 200,
            headers: {
              "Content-Type": "text/html; charset=utf-8",
              "Content-Length": String(bytes.byteLength),
            },
          }),
          { csp: HTML_CSP },
        );
      }

      const parsed = await readJsonBody(request, url.pathname);
      if (parsed instanceof Response) return parsed;

      if (op === "gather") {
        const config = CorpusConfig.parse(parsed);
        const job = await corpusClient(env, config.name).start(config);
        if (!("reused" in job) && !("joined" in job))
          await corpusClient(env, "_registry").register(config);
        return finalize(Response.json(job));
      }
      const { corpus } = CorpusArg.parse(parsed);
      if (op === "stop") return finalize(Response.json(await corpusClient(env, corpus).stop()));
      const queued = await corpusClient(env, corpus).kickIndex();
      return finalize(Response.json({ corpus, queued }));
    } catch (error) {
      const status = error instanceof UserError || error instanceof z.ZodError ? 400 : 500;
      return finalize(problem(status, publicError(error, true), url.pathname, { head: isHead }));
    }
  },
};
