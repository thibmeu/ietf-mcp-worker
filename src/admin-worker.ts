import { z } from "zod";
import { adminReport, renderAdminHtml } from "./admin";
import { CorpusConfig, Name, publicError, UserError } from "./domain";
import { corpusClient, type Env } from "./env";
import { finalize, HTML_CSP, isOperator, problemResponse, readBoundedBody } from "./http";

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
      return finalize(problemResponse(404, "Resource not found.", url.pathname, { head: isHead }));

    const origin = request.headers.get("origin");
    if (origin && origin !== url.origin)
      return finalize(problemResponse(403, "Origin not allowed.", url.pathname, { head: isHead }));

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
        problemResponse(401, "Cloudflare Access authentication required.", url.pathname, {
          head: isHead,
        }),
      );
    }

    if (isDashboard) {
      if (method === "OPTIONS")
        return finalize(new Response(null, { status: 204 }), { allow: "GET, HEAD, OPTIONS" });
      if (method !== "GET" && !isHead)
        return finalize(problemResponse(405, "GET required.", url.pathname, { head: isHead }), {
          allow: "GET, HEAD, OPTIONS",
        });
    } else {
      if (method === "OPTIONS")
        return finalize(new Response(null, { status: 204 }), { allow: "POST, OPTIONS" });
      if (method !== "POST")
        return finalize(problemResponse(405, "POST required.", url.pathname, { head: isHead }), {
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

      const raw = await readBoundedBody(request, url.pathname);
      if (raw instanceof Response) return raw;
      let parsed: unknown;
      try {
        parsed = JSON.parse(new TextDecoder().decode(raw));
      } catch {
        return finalize(problemResponse(400, "Invalid JSON body.", url.pathname));
      }

      if (op === "gather") {
        const config = CorpusConfig.parse(parsed);
        const job = await corpusClient(env, config.name).start(config, { full: true });
        if (!("reused" in job) && !("joined" in job))
          await corpusClient(env, "_registry").register(config);
        return finalize(Response.json(job));
      }
      if (op === "stop") {
        const { corpus } = CorpusArg.parse(parsed);
        return finalize(Response.json(await corpusClient(env, corpus).stop()));
      }
      const { corpus } = z.object({ corpus: Name.optional() }).strict().parse(parsed);
      if (corpus) {
        const queued = await corpusClient(env, corpus).kickIndex();
        return finalize(Response.json({ corpus, queued }));
      }
      const listed = await corpusClient(env, "_registry").list();
      const results = await Promise.all(
        listed.map(async (c) => ({
          corpus: c.name,
          queued: await corpusClient(env, c.name).kickIndex(),
        })),
      );
      return finalize(Response.json({ results }));
    } catch (error) {
      const status = error instanceof UserError || error instanceof z.ZodError ? 400 : 500;
      return finalize(
        problemResponse(status, publicError(error, true), url.pathname, { head: isHead }),
      );
    }
  },
};
