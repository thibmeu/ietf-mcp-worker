import { DurableObject } from "cloudflare:workers";
import { Effect, Schedule, Semaphore } from "effect";
import { Failure } from "./domain";
import { fetchClient, type Env } from "./env";
import { readMailbox, type MailResult } from "./mail";
import { hash } from "./domain";
import { model, POOLING } from "./embeddings";
import { Buffer } from "node:buffer";

const hosts = new Set([
  "datatracker.ietf.org",
  "www.ietf.org",
  "www.rfc-editor.org",
  "rfc-editor.org",
  "queue.rfc-editor.org",
  "api.github.com",
  "raw.githubusercontent.com",
  "mailarchive.ietf.org",
  "archive.ietf.org",
  "seed-store.mnot.net",
  "rfc.fyi",
]);
export const USER_AGENT =
  "ietf-mcp-worker/0.1 (+https://github.com/thibmeu/ietf-mcp-worker)";
export function publicUrl(input: string): URL {
  const url = new URL(input);
  if (
    url.protocol !== "https:" ||
    !hosts.has(url.hostname) ||
    url.username ||
    url.password ||
    url.port
  )
    throw new Error("Upstream URL is not allowed");
  url.hash = "";
  url.searchParams.sort();
  return url;
}
export type CachedResponse = {
  body: string;
  type: string;
  fetchedAt: number;
  status: number;
};
type CacheRow = CachedResponse & {
  key: string;
  etag: string;
  modified: string;
  expires: number;
};

/** One object per origin: coalesces identical requests and limits origin concurrency globally. */
export class SharedFetch extends DurableObject<Env> {
  private inflight = new Map<string, Promise<CachedResponse>>();
  private slots = Semaphore.makeUnsafe(2);
  private mailInflight = new Map<
    string,
    Promise<Awaited<ReturnType<typeof readMailbox>>>
  >();
  private embeddingInflight = new Map<string, Promise<number[]>>();
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS cache (
      key TEXT PRIMARY KEY, body TEXT, type TEXT, fetchedAt INTEGER, status INTEGER,
      etag TEXT, modified TEXT, expires INTEGER)`);
    ctx.storage.sql.exec(
      "CREATE INDEX IF NOT EXISTS cache_expires ON cache(expires)",
    );
    ctx.storage.sql.exec(
      "CREATE TABLE IF NOT EXISTS embeddings (hash TEXT PRIMARY KEY, vector BLOB)",
    );
    ctx.storage.sql.exec(
      "CREATE TABLE IF NOT EXISTS cache_parts (key TEXT, part INTEGER, body TEXT, PRIMARY KEY(key,part))",
    );
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS backoff (until INTEGER)");
  }
  private cached(key: string): CacheRow | undefined {
    const row = this.ctx.storage.sql
      .exec<CacheRow>("SELECT * FROM cache WHERE key=?", key)
      .toArray()[0];
    if (row)
      row.body =
        this.ctx.storage.sql
          .exec<{ body: string }>(
            "SELECT body FROM cache_parts WHERE key=? ORDER BY part",
            key,
          )
          .toArray()
          .map((p) => p.body)
          .join("") || row.body;
    return row;
  }
  private save(
    key: string,
    result: CachedResponse,
    ttl: number,
    etag = "",
    modified = "",
  ) {
    this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec(
        "INSERT OR REPLACE INTO cache VALUES (?,?,?,?,?,?,?,?)",
        key,
        "",
        result.type,
        result.fetchedAt,
        result.status,
        etag,
        modified,
        Date.now() + ttl * 1000,
      );
      this.ctx.storage.sql.exec("DELETE FROM cache_parts WHERE key=?", key);
      for (let start = 0; start < result.body.length; start += 250000)
        this.ctx.storage.sql.exec(
          "INSERT INTO cache_parts VALUES (?,?,?)",
          key,
          start,
          result.body.slice(start, start + 250000),
        );
      this.ctx.storage.sql.exec(
        "DELETE FROM cache_parts WHERE key IN (SELECT key FROM cache WHERE expires<?)",
        Date.now() - 7 * 86400_000,
      );
      this.ctx.storage.sql.exec(
        "DELETE FROM cache WHERE expires<?",
        Date.now() - 7 * 86400_000,
      );
    });
  }
  async embeddings(texts: string[]): Promise<number[][]> {
    if (!this.env.AI) throw new Error("Workers AI is not configured");
    if (texts.length > 32 || texts.some((t) => t.length > 2000))
      throw new Error("Embedding batch limit exceeded");
    const keys = await Promise.all(
      texts.map((t) => hash(`${model}:${POOLING}:${t}`)),
    );
    const promises: Promise<number[]>[] = [];
    const missing: {
      key: string;
      text: string;
      resolve: (v: number[]) => void;
      reject: (e: unknown) => void;
    }[] = [];
    for (let i = 0; i < texts.length; i++) {
      const key = keys[i];
      const row = this.ctx.storage.sql
        .exec<{ vector: ArrayBuffer | string }>(
          "SELECT vector FROM embeddings WHERE hash=?",
          key,
        )
        .toArray()[0];
      if (row) {
        const vector =
          typeof row.vector === "string"
            ? (JSON.parse(row.vector) as number[])
            : Array.from(new Float32Array(row.vector));
        promises.push(Promise.resolve(vector));
        continue;
      }
      const pending = this.embeddingInflight.get(key);
      if (pending) {
        promises.push(pending);
        continue;
      }
      const promise = new Promise<number[]>((resolve, reject) =>
        missing.push({ key, text: texts[i], resolve, reject }),
      );
      this.embeddingInflight.set(key, promise);
      promises.push(promise);
    }
    if (missing.length) {
      // Attach all rejection handlers before starting the batch.
      const all = Promise.all(promises);
      try {
        const result = await this.env.AI.run(model, {
          text: missing.map((m) => m.text),
          pooling: POOLING,
        });
        if (
          !("data" in result) ||
          !result.data ||
          result.data.length !== missing.length
        )
          throw new Error("Embedding response has the wrong shape");
        for (let i = 0; i < missing.length; i++) {
          const values = result.data[i];
          if (values.length !== 384 || values.some((v) => !Number.isFinite(v)))
            throw new Error("Invalid embedding vector");
          this.ctx.storage.sql.exec(
            "INSERT OR REPLACE INTO embeddings VALUES (?,?)",
            missing[i].key,
            new Float32Array(values).buffer,
          );
          missing[i].resolve(values);
        }
      } catch (error) {
        for (const m of missing) m.reject(error);
      } finally {
        for (const m of missing) this.embeddingInflight.delete(m.key);
      }
      return all;
    }
    return Promise.all(promises);
  }
  async mail(list: string, since: string, after: number): Promise<MailResult> {
    const key = `mail:${list}:${since}:${after}`;
    const saved = this.cached(key);
    if (saved && saved.expires > Date.now()) return JSON.parse(saved.body);
    const pending = this.mailInflight.get(key);
    if (pending) return pending;
    const work = readMailbox(list, since, after)
      .then(async (value) => {
        // SQLite cache avoids the KV per-value size limit on full mail batches.
        this.save(
          key,
          {
            body: JSON.stringify(value),
            type: "application/json",
            fetchedAt: Date.now(),
            status: 200,
          },
          900,
        );
        return value;
      })
      .finally(() => this.mailInflight.delete(key));
    this.mailInflight.set(key, work);
    return work;
  }
  async get(
    input: string,
    accept = "application/json",
    ttl = 900,
  ): Promise<CachedResponse> {
    const url = publicUrl(input);
    const key = `${accept}:${url}`;
    const cached = this.cached(key);
    if (cached && cached.expires > Date.now()) return cached;
    const existing = this.inflight.get(key);
    if (existing) return existing;
    const work = Effect.tryPromise({
      try: async (signal) => {
        const backoff = this.ctx.storage.sql
          .exec<{ until: number }>("SELECT until FROM backoff LIMIT 1")
          .toArray()[0];
        if (backoff && backoff.until > Date.now())
          throw new Failure({
            message: `Upstream cooling down until ${new Date(backoff.until).toISOString()}`,
          });
        const headers: Record<string, string> = {
          Accept: accept,
          "User-Agent": USER_AGENT,
        };
        if (cached?.etag) headers["If-None-Match"] = cached.etag;
        if (cached?.modified) headers["If-Modified-Since"] = cached.modified;
        let usedAuth = false;
        if (url.hostname === "api.github.com" && this.env.GITHUB_TOKEN) {
          headers.Authorization = `Bearer ${this.env.GITHUB_TOKEN}`;
          usedAuth = true;
        }
        const fetchFollow = async () => {
          let current = url;
          let res: Response | undefined;
          for (let redirects = 0; redirects < 5; redirects++) {
            res = await fetch(current, {
              headers,
              signal,
              redirect: "manual",
            });
            if (![301, 302, 303, 307, 308].includes(res.status)) break;
            const location = res.headers.get("location");
            await res.body?.cancel();
            if (!location)
              throw new Failure({
                message: `Upstream ${current.hostname} returned redirect without location`,
              });
            const next = publicUrl(new URL(location, current).href);
            if (next.origin !== current.origin) delete headers.Authorization;
            current = next;
          }
          if (!res) throw new Error("No upstream response");
          if ([301, 302, 303, 307, 308].includes(res.status)) {
            await res.body?.cancel();
            throw new Failure({ message: "Too many upstream redirects" });
          }
          return res;
        };
        let response = await fetchFollow();
        // Fine-grained PATs can be rejected by org policies (403, not rate-limited) on public repos; retry unauthenticated once.
        if (
          url.hostname === "api.github.com" &&
          usedAuth &&
          response.status === 403 &&
          response.headers.get("x-ratelimit-remaining") !== "0" &&
          !response.headers.has("retry-after")
        ) {
          await response.body?.cancel();
          delete headers.Authorization;
          usedAuth = false;
          response = await fetchFollow();
        }
        if (response.status === 304 && cached) {
          await response.body?.cancel();
          const now = Date.now();
          const etag = response.headers.get("etag") ?? cached.etag;
          const modified =
            response.headers.get("last-modified") ?? cached.modified;
          this.ctx.storage.sql.exec(
            "UPDATE cache SET fetchedAt=?, expires=?, etag=?, modified=? WHERE key=?",
            now,
            now + ttl * 1000,
            etag,
            modified,
            key,
          );
          return { ...cached, fetchedAt: now };
        }
        const githubRateLimited =
          response.status === 403 &&
          response.headers.get("x-ratelimit-remaining") === "0";
        if (
          !response.ok &&
          (usedAuth || !this.env.GITHUB_TOKEN) &&
          (response.status === 429 ||
            githubRateLimited ||
            response.headers.has("retry-after"))
        ) {
          let seconds = 60;
          const retryAfter = response.headers.get("retry-after");
          const reset = response.headers.get("x-ratelimit-reset");
          if (retryAfter) {
            seconds = /^\d+$/.test(retryAfter)
              ? Number(retryAfter)
              : Math.max(1, (Date.parse(retryAfter) - Date.now()) / 1000);
          } else if (githubRateLimited && reset && /^\d+$/.test(reset)) {
            seconds = Math.max(1, Number(reset) - Date.now() / 1000);
          }
          this.ctx.storage.sql.exec("DELETE FROM backoff");
          this.ctx.storage.sql.exec(
            "INSERT INTO backoff VALUES (?)",
            Date.now() +
              Math.min(86400, Number.isFinite(seconds) ? seconds : 60) * 1000,
          );
        }
        if (!response.ok) {
          let detail = "";
          if (response.body) {
            const reader = response.body.getReader();
            const decoder = new TextDecoder();
            let raw = "";
            try {
              while (raw.length < 2048) {
                const { done, value } = await reader.read();
                if (done) break;
                raw += decoder.decode(value, { stream: true });
              }
              raw += decoder.decode();
            } catch {
              // Ignore body read errors on failed responses.
            } finally {
              await reader.cancel().catch(() => {});
            }
            try {
              const parsed = JSON.parse(raw) as { message?: unknown };
              if (typeof parsed.message === "string" && parsed.message)
                detail = `: ${parsed.message.slice(0, 200)}`;
            } catch {
              const snippet = raw.replace(/\s+/g, " ").trim().slice(0, 120);
              if (snippet) detail = `: ${snippet}`;
            }
          }
          const rem = response.headers.get("x-ratelimit-remaining");
          if (response.status === 403 && rem !== null)
            detail += ` [ratelimit-remaining=${rem}]`;
          throw new Failure({
            message: `Upstream ${url.hostname} returned ${response.status}${detail}`,
            retryable:
              response.status >= 500 && !response.headers.has("retry-after"),
          });
        }
        // Bound decoded bodies too: compressed Content-Length is not a memory limit.
        let body = "",
          bytes = 0;
        const binary = (response.headers.get("content-type") ?? "").includes(
          "pdf",
        );
        if (response.body) {
          const reader = response.body.getReader();
          const decoder = new TextDecoder();
          const parts: Uint8Array[] = [];
          try {
            while (true) {
              const item = await reader.read();
              if (item.done) break;
              bytes += item.value.byteLength;
              if (bytes > 8 * 1024 * 1024)
                throw new Error(
                  "Source exceeds 8 MiB; narrow the page or date window",
                );
              if (binary) parts.push(item.value);
              else body += decoder.decode(item.value, { stream: true });
            }
            body += decoder.decode();
            if (binary) body = Buffer.concat(parts).toString("base64");
          } finally {
            await reader.cancel();
          }
        }
        const result = {
          body,
          status: response.status,
          type: response.headers.get("content-type") ?? "text/plain",
          fetchedAt: Date.now(),
        };
        if (!binary)
          this.save(
            key,
            result,
            ttl,
            response.headers.get("etag") ?? "",
            response.headers.get("last-modified") ?? "",
          );
        return result;
      },
      catch: (cause) =>
        cause instanceof Failure
          ? cause
          : new Failure({ message: String(cause) }),
    }).pipe(Effect.timeout("30 seconds"));
    // Acquire origin slot per attempt so retry backoff never starves other requests.
    const pending = Effect.runPromise(
      this.slots
        .withPermits(1)(work)
        .pipe(
          Effect.retry({
            times: 2,
            schedule: Schedule.exponential("1 second"),
            while: (error) =>
              error instanceof Failure && error.retryable === true,
          }),
        ),
    ).finally(() => this.inflight.delete(key));
    this.inflight.set(key, pending);
    return pending;
  }
}

function edgeCacheKey(url: string, accept: string) {
  const key = new URL("https://edge-cache.ietf-mcp.internal/fetch");
  key.searchParams.set("u", url);
  key.searchParams.set("a", accept);
  return new Request(key.href, { method: "GET" });
}

export async function sharedFetch(
  env: Env,
  url: string,
  accept = "application/json",
  ttl = 900,
): Promise<CachedResponse> {
  const parsed = publicUrl(url);
  const edge =
    typeof caches !== "undefined"
      ? (caches as unknown as { default?: Cache }).default
      : undefined;
  const cacheKey = edge && ttl > 0 ? edgeCacheKey(parsed.href, accept) : null;
  if (edge && cacheKey) {
    try {
      const hit = await edge.match(cacheKey);
      if (hit) {
        return {
          body: await hit.text(),
          type: hit.headers.get("x-upstream-type") ?? "text/plain",
          fetchedAt: Number(hit.headers.get("x-fetched-at") ?? Date.now()),
          status: Number(hit.headers.get("x-upstream-status") ?? 200),
        };
      }
    } catch {
      // Fall through to durable shared cache on edge cache errors.
    }
  }
  const result = await fetchClient(env, parsed.origin).get(
    parsed.href,
    accept,
    ttl,
  );
  if (edge && cacheKey && result.status === 200) {
    const remaining = Math.max(
      1,
      Math.floor(ttl - (Date.now() - result.fetchedAt) / 1000),
    );
    try {
      await edge.put(
        cacheKey,
        new Response(result.body, {
          status: 200,
          headers: {
            "Cache-Control": `public, max-age=${remaining}`,
            "Content-Type": "text/plain; charset=utf-8",
            "X-Upstream-Type": result.type,
            "X-Fetched-At": String(result.fetchedAt),
            "X-Upstream-Status": String(result.status),
          },
        }),
      );
    } catch {
      // Edge caching is best-effort; DO SQLite holds the durable copy.
    }
  }
  return result;
}
