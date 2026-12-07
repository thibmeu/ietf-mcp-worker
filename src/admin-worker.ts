import { z } from "zod";
import { adminReport, renderAdminHtml } from "./admin";
import { CorpusConfig, Name, publicError, UserError } from "./domain";
import { corpusClient, type Env } from "./env";
import { finalize, HTML_CSP, isOperator, problemResponse, readBoundedBody } from "./http";

const CorpusArg = z.object({ corpus: Name }).strict();

function adminRedirect(daysRaw: string | null, msg: string): Response {
  const days = daysRaw === "1" || daysRaw === "30" ? daysRaw : "7";
  return finalize(
    new Response(null, {
      status: 303,
      headers: { Location: `/admin?days=${days}&msg=${encodeURIComponent(msg.slice(0, 200))}` },
    }),
  );
}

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

    const isForm =
      Boolean(op) &&
      (request.headers.get("content-type") ?? "")
        .toLowerCase()
        .startsWith("application/x-www-form-urlencoded");
    if (
      isForm &&
      origin !== url.origin &&
      request.headers.get("sec-fetch-site") !== "same-origin"
    ) {
      return finalize(problemResponse(403, "Origin not allowed.", url.pathname, { head: isHead }));
    }

    let formDays: string | null = null;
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
        const notice = url.searchParams.get("msg")?.trim().slice(0, 200) || undefined;
        const bytes = new TextEncoder().encode(renderAdminHtml(report, { notice }));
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
      const bodyText = new TextDecoder().decode(raw);

      if (isForm) {
        const form = new URLSearchParams(bodyText);
        formDays = form.get("days");
        if (op === "gather") {
          const name = Name.parse((form.get("corpus") ?? "").trim().toLowerCase());
          const full = form.get("full") === "1" || form.get("full") === "on";
          const existing = (await corpusClient(env, "_registry").list()).find(
            (c) => c.name === name,
          );
          const config = existing
            ? CorpusConfig.parse(existing.config)
            : CorpusConfig.parse(
                ["rfcs", "groups"].includes(name) ? { name } : { name, group: name },
              );
          const job = await corpusClient(env, config.name).start(
            config,
            full ? { full: true } : undefined,
          );
          if (!existing && !("reused" in job) && !("joined" in job))
            await corpusClient(env, "_registry").register(config);
          const msg =
            "joined" in job
              ? `Gather already running for ${name}.`
              : "reused" in job
                ? `Reused recent snapshot for ${name}.`
                : `Started ${job.delta ? "delta" : "full"} gather for ${name}.`;
          return adminRedirect(formDays, msg);
        }
        if (op === "stop") {
          const corpus = Name.parse((form.get("corpus") ?? "").trim().toLowerCase());
          await corpusClient(env, corpus).stop();
          return adminRedirect(formDays, `Stopped ${corpus}.`);
        }
        const corpusRaw = (form.get("corpus") ?? "").trim().toLowerCase();
        if (corpusRaw) {
          const corpus = Name.parse(corpusRaw);
          const queued = await corpusClient(env, corpus).kickIndex();
          return adminRedirect(
            formDays,
            queued ? `Queued indexing for ${corpus}.` : `${corpus} already indexed.`,
          );
        }
        const listed = await corpusClient(env, "_registry").list();
        const results = await Promise.all(listed.map((c) => corpusClient(env, c.name).kickIndex()));
        const queued = results.filter(Boolean).length;
        return adminRedirect(
          formDays,
          `Queued _router/vector indexing for ${queued}/${listed.length} corpora.`,
        );
      }

      let parsed: unknown;
      try {
        parsed = JSON.parse(bodyText);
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
      if (isForm && (error instanceof UserError || error instanceof z.ZodError)) {
        return adminRedirect(formDays, `Error: ${publicError(error, true)}`);
      }
      const status = error instanceof UserError || error instanceof z.ZodError ? 400 : 500;
      return finalize(
        problemResponse(status, publicError(error, true), url.pathname, { head: isHead }),
      );
    }
  },
};
