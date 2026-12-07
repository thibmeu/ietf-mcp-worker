import { env as bindings } from "cloudflare:workers";
import { runDurableObjectAlarm, runInDurableObject, reset } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../src/worker";
import adminWorker from "../src/admin-worker";
import { UserError } from "../src/domain";
import { corpusClient, type Env } from "../src/env";
import { sharedFetch } from "../src/fetch";
import { definitions, discover, invoke } from "../src/tools";
import { Corpus } from "../src/corpus";
import { SharedFetch } from "../src/fetch";
import { clearQueryEmbeddingCache, POOLING, QUERY_PREFIX } from "../src/embeddings";
import { gzip, sha256, tar } from "./tar";

const env = bindings as unknown as Env;
const responses = new Map<
  string,
  {
    status: number;
    body: string | Uint8Array<ArrayBuffer> | ReadableStream<Uint8Array>;
    headers?: Record<string, string>;
  }[]
>();
const fetchMock = {
  get: (origin: string) => ({
    intercept: ({ path }: { path: string }) => ({
      reply: (
        status: number,
        body: string | Uint8Array<ArrayBuffer> | ReadableStream<Uint8Array>,
        options?: { headers: Record<string, string> },
      ) => {
        const key = origin + path;
        responses.set(key, [
          ...(responses.get(key) ?? []),
          { body, status, headers: options?.headers },
        ]);
      },
    }),
  }),
};
beforeEach(() => {
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const response = responses.get(url)?.shift();
    if (!response) throw new Error(`Unmocked upstream: ${url}`);
    return new Response(response.body, {
      status: response.status,
      headers: response.headers,
    });
  });
});
afterEach(async () => {
  const pending = [...responses.values()].reduce((n, r) => n + r.length, 0);
  responses.clear();
  clearQueryEmbeddingCache();
  vi.restoreAllMocks();
  await reset();
  expect(pending).toBe(0);
});
async function gather(
  name = "test-rfc",
  body = "1. Introduction\nHTTP cache requirements\n2. Security\nDo not cache secrets.",
  missing: number[] = [],
) {
  const remote = fetchMock.get("https://www.rfc-editor.org");
  remote.intercept({ path: "/rfc/rfc9111.json" }).reply(
    200,
    JSON.stringify({
      title: "HTTP Caching",
      current_status: "Proposed Standard",
    }),
    { headers: { "content-type": "application/json" } },
  );
  remote
    .intercept({ path: "/rfc/rfc9111.txt" })
    .reply(200, body, { headers: { "content-type": "text/plain" } });
  for (const rfc of missing)
    remote.intercept({ path: `/rfc/rfc${rfc}.json` }).reply(404, "Not found");
  const c = corpusClient(env, name);
  await c.start({ name, rfcs: [9111, ...missing] });
  const stub = env.CORPUS.get(env.CORPUS.idFromName(name));
  for (let i = 0; i < 3 + missing.length; i++) await runDurableObjectAlarm(stub);
  return c;
}
describe("shared storage and publication", () => {
  it("embeds overlapping batches only once per distinct text and reuses persisted vectors", async () => {
    const stub = env.UPSTREAM.get(env.UPSTREAM.idFromName("embedding-test"));
    const result = await runInDurableObject(stub, async (_instance, state) => {
      const inputs: string[] = [];
      const poolings: (string | undefined)[] = [];
      const ai = {
        run: async (_model: string, args: { text: string[]; pooling?: string }) => {
          inputs.push(...args.text);
          poolings.push(args.pooling);
          return { data: args.text.map(() => Array(384).fill(0.1)) };
        },
      } as unknown as Ai;
      const service = new SharedFetch(state, { ...env, AI: ai });
      const results = await Promise.all([
        service.embeddings(["alpha", "beta"]),
        service.embeddings(["beta", "gamma"]),
      ]);
      await service.embeddings(["alpha", "gamma"]);
      return { inputs, poolings, dimensions: results[0][0].length };
    });
    expect(result.inputs.sort()).toEqual(["alpha", "beta", "gamma"]);
    expect(result.poolings.every((p) => p === POOLING)).toBe(true);
    expect(result.dimensions).toBe(384);
  });
  it("coalesces simultaneous cold fetches for different consumers", async () => {
    fetchMock
      .get("https://datatracker.ietf.org")
      .intercept({ path: "/api/v1/group/group/?acronym=httpbis" })
      .reply(200, '{"objects":[]}');
    const results = await Promise.all(
      Array.from({ length: 20 }, () =>
        sharedFetch(env, "https://datatracker.ietf.org/api/v1/group/group/?acronym=httpbis"),
      ),
    );
    expect(new Set(results.map((x) => x.body)).size).toBe(1);
    expect(
      (await sharedFetch(env, "https://datatracker.ietf.org/api/v1/group/group/?acronym=httpbis"))
        .body,
    ).toBe(results[0].body);
  });
  it("gathers real writer output and reads it through tools", async () => {
    const c = await gather();
    expect((await c.status()).job).toMatchObject({ state: "done" });
    expect((await c.count()).count).toBe(1);
    expect((await c.search("cache")).items[0].title).toBe("HTTP Caching");
    const read = await invoke(definitions(env), "read_file_section", {
      corpus: "test-rfc",
      id: "rfcs/rfc9111",
      section: "2",
    });
    expect(read).toMatchObject({ text: "2. Security\nDo not cache secrets." });
  });
  it("joins a running job and retains the old publication after a failed refresh", async () => {
    const c = await gather();
    const old = (await c.overview()).version;
    const started = (await c.start({ name: "test-rfc", rfcs: [99999] })) as {
      id: string;
    };
    expect(await c.start({ name: "test-rfc", rfcs: [99999] })).toMatchObject({
      id: started.id,
      joined: true,
    });
    fetchMock
      .get("https://www.rfc-editor.org")
      .intercept({ path: "/rfc/rfc99999.json" })
      .reply(404, "Not found");
    const stub = env.CORPUS.get(env.CORPUS.idFromName("test-rfc"));
    await runDurableObjectAlarm(stub); // 404: skipped
    await runDurableObjectAlarm(stub); // empty refresh: refused
    expect((await c.status()).job).toMatchObject({
      state: "failed",
      error: expect.stringContaining("no documents"),
    });
    expect((await c.overview()).version).toBe(old);
    expect((await c.count()).count).toBe(1);
  });
  it("skips a missing source and publishes the rest", async () => {
    const c = await gather("partial", undefined, [99999]);
    const status = await c.status();
    expect(status.job).toMatchObject({
      state: "done",
      skipped: ["https://www.rfc-editor.org/rfc/rfc99999.json"],
    });
    expect((await c.count()).count).toBe(1);
  });
  it("cancelling does not publish staged data", async () => {
    const c = corpusClient(env, "cancelled");
    await c.start({ name: "cancelled", rfcs: [1] });
    await c.stop();
    expect((await c.status()).job?.state).toBe("cancelled");
    expect((await c.status()).publication).toEqual([]);
  });
  it("enforces an atomic global execution budget across simultaneous clients and blocks zero budgets", async () => {
    const registry = corpusClient(env, "_registry");
    expect(await registry.reserveExecution(0, "zero")).toBe(false);
    const accepted = await Promise.all(
      Array.from({ length: 20 }, () => registry.reserveExecution(3)),
    );
    expect(accepted.filter(Boolean)).toHaveLength(3);
  });
  it("fails an initial gather that produces no documents", async () => {
    fetchMock
      .get("https://www.rfc-editor.org")
      .intercept({ path: "/rfc/rfc99998.json" })
      .reply(404, "Not found");
    const c = corpusClient(env, "empty-first");
    await c.start({ name: "empty-first", rfcs: [99998] });
    for (let i = 0; i < 3; i++) await alarm("empty-first");
    expect((await c.status()).job).toMatchObject({
      state: "failed",
      error: expect.stringContaining("no documents"),
    });
    expect((await c.status()).publication).toEqual([]);
  });
});

async function rpc(method: string, params: unknown, runtime = env) {
  const response = await worker.fetch(
    new Request("https://test/mcp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    }),
    runtime,
  );
  return { status: response.status, body: (await response.json()) as any };
}
describe("public MCP", () => {
  it("advertises hybrid mode (core direct tools + search/execute) with annotations and bundled resources", async () => {
    const response = await rpc("tools/list", {});
    expect(response.status).toBe(200);
    expect(response.body.result.tools.map((t: any) => t.name)).toEqual([
      "search",
      "execute",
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
    ]);
    const searchTool = response.body.result.tools.find((t: any) => t.name === "search");
    expect(searchTool.annotations?.readOnlyHint).toBe(true);
    expect(definitions(env)).toHaveProperty("start_gather");
    expect(definitions(env)).not.toHaveProperty("stop_gather");
    const resources = await rpc("resources/list", {});
    expect(
      resources.body.result.resources.some((r: any) => r.uri.includes("ietf-reviewing/SKILL.md")),
    ).toBe(true);
    const largeSkill = await rpc("tools/call", {
      name: "read_skill",
      arguments: { path: "ietf-http/SKILL.md", start: 1, lines: 20 },
    });
    expect(largeSkill.body.result.isError).not.toBe(true);
    expect(JSON.parse(largeSkill.body.result.content[0].text)).toMatchObject({
      path: "ietf-http/SKILL.md",
      start: 1,
      end: 20,
      partial: true,
    });
  });
  it("exposes direct tools without code-mode search when EVAL service is unavailable", async () => {
    const response = await rpc("tools/list", {}, { ...env, EVAL: undefined });
    const names = response.body.result.tools.map((t: any) => t.name);
    expect(names).toContain("search_corpus");
    expect(names).not.toContain("execute");
    expect(names).not.toContain("search");
    expect(names).toContain("start_gather");
    expect(names).not.toContain("stop_gather");
  });
  it("runs code through the real sandbox and rejects network access", async () => {
    const response = await rpc("tools/call", {
      name: "execute",
      arguments: {
        code: "async () => { const data = await ietf.call('list_corpora', {}); return data.length; }",
      },
    });
    expect(response.body.result.isError).not.toBe(true);
    expect(JSON.parse(response.body.result.content[0].text)).toBe(0);
    const network = await rpc("tools/call", {
      name: "execute",
      arguments: {
        code: "async () => { return (await fetch('https://example.com')).status; }",
      },
    });
    expect(network.body.result.isError).toBe(true);
  });
  it("handles CORS for MCP clients while rejecting unauthenticated/cross-origin admin mutations and oversized bodies", async () => {
    const preflight = await worker.fetch(
      new Request("https://test/mcp", {
        method: "OPTIONS",
        headers: { origin: "https://claude.ai" },
      }),
      env,
    );
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("access-control-allow-origin")).toBe("*");
    const crossMcp = await worker.fetch(
      new Request("https://test/mcp", {
        method: "POST",
        headers: {
          origin: "https://chatgpt.com",
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/list",
          params: {},
        }),
      }),
      env,
    );
    expect(crossMcp.status).toBe(200);
    expect(crossMcp.headers.get("access-control-allow-origin")).toBe("*");
    expect(
      (
        await adminWorker.fetch(
          new Request("https://test/admin/gather", {
            method: "POST",
            body: "{}",
          }),
          env,
        )
      ).status,
    ).toBe(401);
    expect(
      (
        await adminWorker.fetch(
          new Request("https://test/admin/gather", {
            method: "POST",
            headers: { origin: "https://attacker.example" },
            body: "{}",
          }),
          env,
        )
      ).status,
    ).toBe(403);
    // Main worker no longer serves /admin/* (owned exclusively by ietf-mcp-admin).
    expect((await worker.fetch(new Request("https://test/admin"), env)).status).toBe(404);
    expect(
      (
        await worker.fetch(
          new Request("https://test/mcp", {
            method: "POST",
            body: "x".repeat(65000),
          }),
          env,
        )
      ).status,
    ).toBe(413);
  });
  it("authorizes operator routes via native ctx.access.getIdentity() and fails closed", async () => {
    const accessEnv: Env = {
      ...env,
      CF_ACCESS_AUD: "expected-aud",
      OPERATOR_EMAIL: "owner@example.com",
    };
    const makeCtx = (aud: string, identity: Record<string, unknown> | undefined) =>
      ({
        access: { aud, getIdentity: async () => identity },
      }) as unknown as ExecutionContext;
    const postStop = (ctx?: ExecutionContext) =>
      adminWorker.fetch(
        new Request("https://test/admin/stop", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ corpus: "none" }),
        }),
        accessEnv,
        ctx,
      );
    expect((await postStop(makeCtx("expected-aud", { email: "owner@example.com" }))).status).toBe(
      200,
    );
    expect((await postStop(makeCtx("expected-aud", { service_token_status: true }))).status).toBe(
      200,
    );
    expect((await postStop(makeCtx("expected-aud", { email: "other@example.com" }))).status).toBe(
      401,
    );
    expect((await postStop(makeCtx("wrong-aud", { email: "owner@example.com" }))).status).toBe(401);
    expect((await postStop(makeCtx("expected-aud", undefined))).status).toBe(401);
    expect((await postStop(undefined)).status).toBe(401);
  });
});

const alarm = (name: string) => runDurableObjectAlarm(env.CORPUS.get(env.CORPUS.idFromName(name)));

describe("public gathering and derived records", () => {
  it("lets anyone gather a verified IETF group, reuses a fresh one, rejects unknown groups, and enforces the daily budget", async () => {
    const dt = fetchMock.get("https://datatracker.ietf.org");
    dt.intercept({
      path: "/api/v1/group/group/?acronym=boguswg&limit=100",
    }).reply(200, JSON.stringify({ objects: [] }));
    fetchMock
      .get("https://mailarchive.ietf.org")
      .intercept({ path: "/api/v1/stats/msg_counts/?list=boguswg" })
      .reply(404, JSON.stringify({ error: "list not found" }));
    await expect(invoke(definitions(env), "start_gather", { name: "boguswg" })).rejects.toThrow(
      "Unknown IETF/IRTF group or mailing list",
    );
    dt.intercept({
      path: "/api/v1/group/group/?acronym=pubwg&limit=100",
    }).reply(200, JSON.stringify({ objects: [{ acronym: "pubwg", name: "Public WG" }] }));
    const store = fetchMock.get("https://seed-store.mnot.net");
    const seedBytes = await gzip(tar([["files/drafts/draft-ietf-pubwg-00.txt", "Draft text"]]));
    store
      .intercept({ path: "/v11/index.json" })
      .reply(200, JSON.stringify({ schema_version: 11, corpora: [{ name: "pubwg" }] }));
    store.intercept({ path: "/v11/pubwg/manifest.json" }).reply(
      200,
      JSON.stringify({
        version: "1",
        bundle: "pubwg/pubwg-1.tar.gz",
        bundle_sha256: await sha256(seedBytes),
      }),
    );
    store.intercept({ path: "/v11/pubwg/pubwg-1.tar.gz" }).reply(200, seedBytes);
    const limited = { ...env, DAILY_GATHERS: "1" };
    const job = (await invoke(definitions(limited), "start_gather", {
      name: "pubwg",
    })) as { state: string };
    expect(job.state).toBe("running");
    for (let i = 0; i < 3; i++) await alarm("pubwg");
    expect(await invoke(definitions(limited), "start_gather", { name: "pubwg" })).toMatchObject({
      reused: true,
    });
    dt.intercept({
      path: "/api/v1/group/group/?acronym=otherwg&limit=100",
    }).reply(200, JSON.stringify({ objects: [{ acronym: "otherwg", name: "Other WG" }] }));
    await expect(invoke(definitions(limited), "start_gather", { name: "otherwg" })).rejects.toThrow(
      "budget",
    );
    await expect(invoke(definitions(env), "start_gather", { name: "rfcs" })).rejects.toThrow(
      "operator",
    );
    expect((await corpusClient(env, "_registry").list()).map((c) => c.name)).toContain("pubwg");
  });
  it("searches with linear-time regex and reports what was scanned", async () => {
    await gather();
    const result = (await invoke(definitions(env), "grep_corpus", {
      corpus: "test-rfc",
      pattern: "cache\\s+SECRETS",
      regex: true,
    })) as any;
    expect(result).toMatchObject({ scanned: 1, total: 1, nextOffset: null });
    expect(result.items[0].hits).toEqual([{ line: 4, text: "Do not cache secrets." }]);
    await expect(
      invoke(definitions(env), "grep_corpus", {
        corpus: "test-rfc",
        pattern: "(a)\\1",
        regex: true,
      }),
    ).rejects.toThrow("Invalid regex");
    // Scans past non-matching records when limit is smaller than total docs (rfc9111 is cached by gather()).
    const remote = fetchMock.get("https://www.rfc-editor.org");
    remote
      .intercept({ path: "/rfc/rfc9110.json" })
      .reply(200, JSON.stringify({ title: "RFC 9110" }));
    remote.intercept({ path: "/rfc/rfc9110.txt" }).reply(200, "No match here.");
    await corpusClient(env, "test-rfc-multi").start({
      name: "test-rfc-multi",
      rfcs: [9110, 9111],
    });
    const stub = env.CORPUS.get(env.CORPUS.idFromName("test-rfc-multi"));
    for (let i = 0; i < 6; i++) await runDurableObjectAlarm(stub);
    const multi = (await invoke(definitions(env), "grep_corpus", {
      corpus: "test-rfc-multi",
      pattern: "cache\\s+SECRETS",
      regex: true,
      limit: 1,
    })) as any;
    expect(multi).toMatchObject({ scanned: 2, total: 2, nextOffset: null });
    expect(multi.items).toHaveLength(1);
    expect(multi.items[0].id).toBe("rfcs/rfc9111");
    // read_file_section resolves citation URLs directly against the snapshot.
    expect(
      await invoke(definitions(env), "read_file_section", {
        corpus: "test-rfc-multi",
        id: "https://www.rfc-editor.org/rfc/rfc9111.txt",
      }),
    ).toMatchObject({ id: "rfcs/rfc9111" });
  });
  it("returns the RFC reference graph in both directions", async () => {
    fetchMock
      .get("https://www.rfc-editor.org")
      .intercept({ path: "/rfc/rfc9111.json" })
      .reply(200, JSON.stringify({ title: "HTTP Caching" }));
    fetchMock
      .get("https://rfc.fyi")
      .intercept({ path: "/var/refs.json" })
      .reply(
        200,
        JSON.stringify({
          "9111": { normative: ["9110", "2119"] },
          "9110": { normative: ["9111"] },
          "9112": { informative: ["9111"] },
        }),
      );
    expect(await invoke(definitions(env), "get_rfc_info", { rfc: "9111" })).toMatchObject({
      title: "HTTP Caching",
      references: { normative: [2119, 9110], informative: [] },
      citedBy: { normative: [9110], informative: [9112], count: 2 },
    });
  });
  it("resolves get_draft flexibly (without prefix/rev and live fallback) and strips rev on draft_status", async () => {
    fetchMock
      .get("https://datatracker.ietf.org")
      .intercept({
        path: "/api/v1/doc/document/?limit=100&name=draft-example-thing",
      })
      .reply(
        200,
        JSON.stringify({
          objects: [{ name: "draft-example-thing", rev: "02" }],
        }),
      );
    fetchMock
      .get("https://www.ietf.org")
      .intercept({ path: "/archive/id/draft-example-thing-02.txt" })
      .reply(200, "1. Overview\nHello draft");
    const liveDraft = (await invoke(definitions(env), "get_draft", {
      id: "draft-example-thing",
    })) as any;
    expect(liveDraft).toMatchObject({
      id: "drafts/draft-example-thing-02",
      live: true,
      text: "1. Overview\nHello draft",
    });
    // Datatracker draft URL resolves to the same cached plain-text draft without web scraping.
    expect(
      await invoke(definitions(env), "get_draft", {
        id: "https://datatracker.ietf.org/doc/html/draft-example-thing/",
      }),
    ).toMatchObject({
      id: "drafts/draft-example-thing-02",
      text: "1. Overview\nHello draft",
    });
    const status = (await invoke(definitions(env), "draft_status", {
      name: "draft-example-thing-02",
    })) as any;
    expect(status.items[0]).toMatchObject({
      name: "draft-example-thing",
      rev: "02",
    });
  });
  it("caches summaries per content and charges the budget once", async () => {
    await gather();
    let calls = 0;
    const ai = {
      run: async () => {
        calls++;
        return { response: "Caching rules [1]." };
      },
    } as unknown as Ai;
    const defs = definitions({ ...env, AI: ai });
    const first = await invoke(defs, "summarize", {
      corpus: "test-rfc",
      id: "rfcs/rfc9111",
    });
    expect(first).toMatchObject({
      summary: "Caching rules [1].",
      cached: false,
    });
    expect(
      await invoke(defs, "summarize", {
        corpus: "test-rfc",
        id: "rfcs/rfc9111",
      }),
    ).toMatchObject({ cached: true });
    expect(calls).toBe(1);
  });
  it("consolidates GitHub authors through Datatracker and filters by person", async () => {
    fetchMock
      .get("https://api.github.com")
      .intercept({ path: "/repos/o/r/issues?page=1&per_page=100&state=all" })
      .reply(
        200,
        JSON.stringify(
          ["mnot", "someone"].map((login, i) => ({
            number: i + 1,
            title: `Issue ${i + 1}`,
            body: "text",
            html_url: `https://github.com/o/r/issues/${i + 1}`,
            created_at: "2026-01-01T00:00:00Z",
            user: { login },
            state: "open",
            labels: [],
            comments: 0,
          })),
        ),
      );
    fetchMock
      .get("https://datatracker.ietf.org")
      .intercept({
        path: "/api/v1/person/personextresource/?limit=100&name=github_username",
      })
      .reply(
        200,
        JSON.stringify({
          meta: { next: null },
          objects: [{ value: "mnot", person: "/api/v1/person/person/103881/" }],
        }),
      );
    const c = corpusClient(env, "people-test");
    await c.start({ name: "people-test", repos: ["o/r"] });
    for (let i = 0; i < 5; i++) await alarm("people-test");
    expect((await c.status()).job).toMatchObject({ state: "done" });
    const found = (await invoke(definitions(env), "find_person", {
      corpus: "people-test",
      query: "mnot",
    })) as any;
    expect(found.items[0]).toMatchObject({
      id: "people/103881",
      metadata: { github: ["mnot"], linkedBy: "datatracker" },
    });
    expect((await c.count({ person: "people/103881", kind: "issues" })).count).toBe(1);
    expect((await c.count({ kind: "identity-links" })).count).toBe(0);
  });
});

describe("seed snapshots", () => {
  async function seedStore(name: string, bundle: Uint8Array<ArrayBuffer>, checksum?: string) {
    const store = fetchMock.get("https://seed-store.mnot.net");
    store
      .intercept({ path: "/v11/index.json" })
      .reply(200, JSON.stringify({ schema_version: 11, corpora: [{ name }] }));
    store.intercept({ path: `/v11/${name}/manifest.json` }).reply(
      200,
      JSON.stringify({
        version: "20261122T234039Z",
        bundle: `${name}/${name}-20261122T234039Z.tar.gz`,
        bundle_sha256: checksum ?? (await sha256(bundle)),
      }),
    );
    store.intercept({ path: `/v11/${name}/${name}-20261122T234039Z.tar.gz` }).reply(200, bundle);
  }
  const bundle = () =>
    gzip(
      tar([
        ["documents.json", "{}"],
        ["embeddings.db", "x".repeat(2000)],
        [
          "files/threads/2026-01-01-hello.md",
          "# Hello\n\n### [1] 2026-01-01 10:00 — Ann Author\n\nhi\n\n### [2] 2026-01-02 10:00 — Bob Builder\n\nhello\n",
        ],
        ["files/drafts/draft-ietf-x-00.txt", "Draft text"],
        ["topics.json", JSON.stringify({ clusters: [{ label: "hello", size: 1 }] })],
      ]),
    );
  it("verifies a single seed download across checkpoints, stages mail delta before publication, and keeps published versions immutable", async () => {
    const many = Array.from(
      { length: 1502 },
      (_, i) => `### [${i + 1}] 2026-01-01 10:00 — Ann Author\n\nmsg ${i + 1}\n`,
    ).join("\n");
    const bigBundle = await gzip(
      tar([
        ["documents.json", "{}"],
        ["files/threads/2026-01-01-hello.md", `# Hello\n\n${many}`],
        ["files/drafts/draft-ietf-x-00.txt", "Draft text"],
        ["topics.json", JSON.stringify({ clusters: [{ label: "hello", size: 1 }] })],
      ]),
    );
    await seedStore("seedwg", bigBundle);
    fetchMock
      .get("https://datatracker.ietf.org")
      .intercept({ path: "/api/v1/group/group/?acronym=seedwg&limit=100" })
      .reply(200, JSON.stringify({ objects: [{ list_email: "seedwg@ietf.org" }] }));
    vi.spyOn(SharedFetch.prototype, "mail")
      .mockResolvedValueOnce({
        epoch: "42",
        next: 10,
        docs: [
          {
            id: "mail/seedwg/10",
            kind: "threads",
            title: "Delta 1",
            text: "first delta message",
            url: "https://mailarchive.ietf.org/arch/msg/seedwg/10",
            date: "2026-01-03T00:00:00Z",
            author: "Ann Author",
            thread: "Delta 1",
          },
        ],
      })
      .mockResolvedValueOnce({
        epoch: "42",
        next: null,
        docs: [
          {
            id: "mail/seedwg/11",
            kind: "threads",
            title: "Delta 2",
            text: "second delta message",
            url: "https://mailarchive.ietf.org/arch/msg/seedwg/11",
            date: "2026-01-04T00:00:00Z",
            author: "Bob Builder",
            thread: "Delta 2",
          },
        ],
      });
    const c = corpusClient(env, "seedwg");
    expect(await c.start({ name: "seedwg" })).toMatchObject({ seed: true });
    await alarm("seedwg"); // pass 1: download once, verify SHA-256, write 1502 thread msgs & checkpoint
    expect((await c.status()).publication).toEqual([]);
    await alarm("seedwg"); // pass 2: unpack remaining draft + topics from local seed_blob (no 2nd download!)
    expect((await c.status()).publication).toEqual([]);
    await alarm("seedwg"); // enqueue mail delta into staging (phase = "delta"); still unpublished
    const mid = await c.status();
    expect(mid.job).toMatchObject({ state: "running", phase: "delta" });
    expect(mid.pending).toBe(1);
    expect(mid.publication).toEqual([]);
    await alarm("seedwg"); // runs both delta batches and publishes atomically once complete
    const status = await c.status();
    expect(status.publication).toHaveLength(1);
    expect(status.pending).toBe(0);
    expect(status.job).toMatchObject({ state: "done", seed: true });
    expect((await c.count({ kind: "threads" })).count).toBe(1504);
    expect((await c.count({ kind: "topics" })).count).toBe(1);
    expect((await c.get("drafts/draft-ietf-x-00"))?.text).toBe("Draft text");
    expect((await c.get("mail/seedwg/11"))?.text).toBe("second delta message");
  });
  it("cancelling an in-flight seed read never publishes partial rows", async () => {
    const bytes = await bundle();
    const store = fetchMock.get("https://seed-store.mnot.net");
    store.intercept({ path: "/v11/index.json" }).reply(
      200,
      JSON.stringify({
        schema_version: 11,
        corpora: [{ name: "cancelseed" }],
      }),
    );
    store.intercept({ path: "/v11/cancelseed/manifest.json" }).reply(
      200,
      JSON.stringify({
        version: "20261122T234039Z",
        bundle: "cancelseed/cancelseed-20261122T234039Z.tar.gz",
        bundle_sha256: await sha256(bytes),
      }),
    );
    let step = 0;
    store.intercept({ path: "/v11/cancelseed/cancelseed-20261122T234039Z.tar.gz" }).reply(
      200,
      new ReadableStream<Uint8Array>({
        async pull(controller) {
          if (step === 0) {
            step = 1;
            controller.enqueue(bytes.subarray(0, 16));
            return;
          }
          // Cancel the job while seedPass is mid-read, then deliver the rest of the archive.
          await corpusClient(env, "cancelseed").stop();
          controller.enqueue(bytes.subarray(16));
          controller.close();
        },
      }),
    );
    const c = corpusClient(env, "cancelseed");
    await c.start({ name: "cancelseed" });
    const stub = env.CORPUS.get(env.CORPUS.idFromName("cancelseed"));
    await runDurableObjectAlarm(stub);
    await runDurableObjectAlarm(stub);
    const status = await c.status();
    expect(status.job?.state).toBe("cancelled");
    expect(status.publication).toEqual([]);
  });
  it("projects catalogue reads in SQLite without returning bodies and reports offset cap instead of invalid nextOffset", async () => {
    const c = await gather("proj-test", "A".repeat(5000));
    const cat = await c.query({}, 0);
    expect(cat.items[0].text).toBe("");
    expect((cat.items[0] as any).partial).toBe(true);
    const sliced = await c.query({}, 10);
    expect(sliced.items[0].text).toBe("A".repeat(10));
    expect((sliced.items[0] as any).partial).toBe(true);
    // Test boundary at MAX_OFFSET (100,000) with one extra matching record.
    const stub = env.CORPUS.get(env.CORPUS.idFromName("cap-test"));
    await runInDurableObject(stub, async (_instance, state) => {
      state.storage.sql.exec(
        "CREATE TABLE IF NOT EXISTS publication (version TEXT PRIMARY KEY, published TEXT)",
      );
      state.storage.transactionSync(() => {
        state.storage.sql.exec("INSERT INTO publication VALUES ('v1','2026-01-01')");
        for (let i = 0; i < 100_002; i++) {
          state.storage.sql.exec(
            "INSERT INTO documents VALUES ('v1',?,'drafts','t','x','u','2026-01-01','','','','','[]','{}','h')",
            `d/${String(i).padStart(6, "0")}`,
          );
        }
      });
    });
    const cap = corpusClient(env, "cap-test");
    const lastPage = await cap.query({ offset: 100_000, limit: 1 }, 0);
    expect(lastPage.items).toHaveLength(1);
    expect(lastPage.nextOffset).toBeNull();
    expect((lastPage as any).truncated).toBe(true);
    expect((lastPage as any).reason).toContain("100000");
    const grepLast = await cap.grep("x", { offset: 100_000, limit: 1 });
    expect(grepLast.nextOffset).toBeNull();
    expect((grepLast as any).truncated).toBe(true);
    const scanLast = await cap.scan("x", true, { offset: 100_000, limit: 1 });
    expect(scanLast.nextOffset).toBeNull();
    expect((scanLast as any).truncated).toBe(true);
  });
  it("spends only one gather budget reservation when two public callers start the same corpus concurrently", async () => {
    const dt = fetchMock.get("https://datatracker.ietf.org");
    dt.intercept({
      path: "/api/v1/group/group/?acronym=racewg&limit=100",
    }).reply(200, JSON.stringify({ objects: [{ acronym: "racewg", name: "Race WG" }] }));
    const store = fetchMock.get("https://seed-store.mnot.net");
    const bytes = await gzip(tar([["files/drafts/draft-ietf-racewg-00.txt", "Draft text"]]));
    store
      .intercept({ path: "/v11/index.json" })
      .reply(200, JSON.stringify({ schema_version: 11, corpora: [{ name: "racewg" }] }));
    store.intercept({ path: "/v11/racewg/manifest.json" }).reply(
      200,
      JSON.stringify({
        version: "20261122T234039Z",
        bundle: "racewg/racewg-20261122T234039Z.tar.gz",
        bundle_sha256: await sha256(bytes),
      }),
    );
    const limited = { ...env, DAILY_GATHERS: "1" };
    const [a, b] = (await Promise.all([
      invoke(definitions(limited), "start_gather", { name: "racewg" }),
      invoke(definitions(limited), "start_gather", { name: "racewg" }),
    ])) as any[];
    expect(a.id).toBe(b.id);
    expect([Boolean(a.joined), Boolean(b.joined)].sort()).toEqual([false, true]);
    await corpusClient(env, "racewg").stop();
  });
  it("rejects a bundle whose checksum does not match the manifest", async () => {
    await seedStore("badseed", await bundle(), "0".repeat(64));
    const c = corpusClient(env, "badseed");
    await c.start({ name: "badseed" });
    await alarm("badseed");
    expect((await c.status()).job).toMatchObject({
      state: "failed",
      error: expect.stringContaining("checksum"),
    });
    expect((await c.status()).publication).toEqual([]);
  });
});

describe("meeting_agenda", () => {
  const agenda124 = {
    "124": [
      { objtype: "parent", id: 1008, name: "gen", description: "General Area" },
      { objtype: "location", id: 2001, name: "Notre Dame", short: "ND" },
      {
        objtype: "session",
        status: "sched",
        group: { acronym: "httpbis", name: "HTTP" },
        name: "HTTP",
        start: "2025-11-03T14:30:00Z",
        duration: "2:00:00",
        location: "Place du Canada",
        is_bof: false,
        agenda: "https://datatracker.ietf.org/meeting/124/materials/agenda-124-httpbis-00",
        presentations: [{ title: "Should be dropped" }],
      },
      {
        objtype: "session",
        status: "sched",
        group: { acronym: "tls", name: "Transport Layer Security" },
        name: "Transport Layer Security",
        start: "2025-11-04T14:30:00Z",
        duration: "2:00:00",
        location: "Grand Salon",
        is_bof: false,
        agenda: "https://datatracker.ietf.org/meeting/124/materials/agenda-124-tls-00",
      },
      {
        objtype: "session",
        status: "sched",
        group: { acronym: "ace", name: "ACE" },
        name: "Authentication and Authorization for Constrained Environments",
        start: "2025-11-03T17:00:00Z",
        duration: "1:00:00",
        location: "Notre Dame",
        is_bof: false,
        agenda: "https://datatracker.ietf.org/meeting/124/materials/agenda-124-ace-00",
      },
      {
        objtype: "session",
        status: "canceled",
        group: { acronym: "icnrg", name: "ICNRG" },
        name: "Information-Centric Networking",
        start: "2025-11-03T14:30:00Z",
        duration: "1:00:00",
        location: "Van Horne",
        is_bof: false,
      },
      {
        objtype: "session",
        status: "resched",
        group: { acronym: "lsvr", name: "LSVR" },
        name: "Link State Vector Routing",
        start: "2025-11-03T17:00:00Z",
        duration: "1:00:00",
        location: "Agora",
        is_bof: false,
      },
      {
        objtype: "session",
        status: "schedw",
        group: { acronym: "ietf-trust", name: "IETF Trust" },
        name: "IETF Trust Office Hours",
        start: "2025-11-03T19:00:00Z",
        duration: "1:00:00",
        location: "St-Laurent",
        is_bof: false,
      },
      {
        objtype: "session",
        group: { acronym: "ietf", name: "IETF" },
        name: "Open Plenary",
        start: "2025-11-05T22:00:00Z",
        duration: "2:00:00",
        location: "Grand Salon",
        is_bof: false,
      },
      {
        objtype: "session",
        status: "sched",
        group: { acronym: "plants", name: "PKI, Logs, And Tree Signatures" },
        name: "PKI, Logs, And Tree Signatures",
        start: "2025-11-04T22:00:00Z",
        duration: "1:30:00",
        location: "Place du Canada",
        is_bof: true,
        agenda: "https://datatracker.ietf.org/meeting/124/materials/agenda-124-plants-00",
      },
      {
        // 19:30 America/New_York on 2025-11-03 (00:30 UTC on 2025-11-04)
        objtype: "session",
        status: "sched",
        group: { acronym: "quic", name: "QUIC" },
        name: "QUIC Evening Session",
        start: "2025-11-04T00:30:00Z",
        duration: "1:30:00",
        location: "Laurier",
        is_bof: false,
      },
      {
        objtype: "session",
        status: "sched",
        group: { acronym: "dtn", name: "DTN" },
        name: "Delay/Disruption Tolerant Networking",
        start: "2025-11-06T19:30:00Z",
        duration: "2:00:00",
        location: "Agora",
        is_bof: false,
      },
    ],
  };
  function mockMeeting(
    meeting = "124",
    payload: unknown = agenda124,
    timeZone = "America/New_York",
  ) {
    const dt = fetchMock.get("https://datatracker.ietf.org");
    dt.intercept({ path: `/meeting/${meeting}/agenda.json` }).reply(200, JSON.stringify(payload));
    dt.intercept({
      path: `/api/v1/meeting/meeting/?limit=100&number=${meeting}`,
    }).reply(
      200,
      JSON.stringify({
        meta: { next: null },
        objects: [{ number: meeting, time_zone: timeZone }],
      }),
    );
  }
  it("filters by case-insensitive groups, reports notFound, maps venue-local date across UTC midnight, and drops canceled/non-session rows", async () => {
    mockMeeting();
    const byGroup = (await invoke(definitions(env), "meeting_agenda", {
      meeting: "124",
      groups: ["HTTPBIS", "tls", "missingwg"],
    })) as any;
    expect(byGroup.meeting).toBe("124");
    expect(byGroup.timeZone).toBe("America/New_York");
    expect(byGroup.notFound).toEqual(["missingwg"]);
    expect(byGroup.sessions.map((s: any) => s.group)).toEqual(["httpbis", "tls"]);
    expect(Object.keys(byGroup.sessions[0]).sort()).toEqual([
      "agenda",
      "bof",
      "duration",
      "group",
      "name",
      "room",
      "start",
    ]);
    expect(byGroup.sessions[0]).not.toHaveProperty("presentations");

    // Second call hits shared cache (no additional upstream fetches mocked).
    const onMonday = (await invoke(definitions(env), "meeting_agenda", {
      meeting: "124",
      date: "2025-11-03",
    })) as any;
    // Evening QUIC session (2025-11-04T00:30:00Z) falls on 2025-11-03 in America/New_York.
    expect(onMonday.sessions.map((s: any) => s.group)).toEqual([
      "httpbis",
      "ace",
      "ietf-trust",
      "quic",
    ]);
    // Unfiltered live sessions exclude canceled, resched, parent, and location, while keeping schedw, no-status, and BoFs.
    const all = (await invoke(definitions(env), "meeting_agenda", {
      meeting: "124",
    })) as any;
    const groups = all.sessions.map((s: any) => s.group);
    expect(groups).not.toContain("icnrg");
    expect(groups).not.toContain("lsvr");
    expect(groups).toContain("ietf-trust");
    expect(groups).toContain("ietf");
    expect(all.sessions.find((s: any) => s.group === "plants")).toMatchObject({
      bof: true,
      room: "Place du Canada",
    });
  });
  it("validates meeting format and group count, and turns 404 into a clear UserError", async () => {
    const defs = definitions(env);
    await expect(invoke(defs, "meeting_agenda", { meeting: "../x" })).rejects.toThrow();
    await expect(invoke(defs, "meeting_agenda", { meeting: "127a" })).rejects.toThrow();
    await expect(
      invoke(defs, "meeting_agenda", {
        meeting: "124",
        groups: Array.from({ length: 51 }, (_, i) => `wg${i}`),
      }),
    ).rejects.toThrow();
    fetchMock
      .get("https://datatracker.ietf.org")
      .intercept({ path: "/meeting/9999/agenda.json" })
      .reply(404, "Not Found");
    await expect(invoke(defs, "meeting_agenda", { meeting: "9999" })).rejects.toThrow(UserError);
    fetchMock
      .get("https://datatracker.ietf.org")
      .intercept({ path: "/meeting/9998/agenda.json" })
      .reply(404, "Not Found");
    await expect(invoke(defs, "meeting_agenda", { meeting: "9998" })).rejects.toThrow(
      /no published agenda for IETF 9998/i,
    );
  });
  it("caps output at 100 sessions with truncated metadata and reuses one upstream fetch across calls", async () => {
    const synthetic = {
      "127": Array.from({ length: 250 }, (_, i) => ({
        objtype: "session",
        status: "sched",
        group: { acronym: `wg${i}`, name: `WG ${i}` },
        name: `Working Group ${i}`,
        start: `2026-11-0${(i % 5) + 1}T10:00:00Z`,
        duration: "1:00:00",
        location: "Hall A",
        is_bof: false,
      })),
    };
    mockMeeting("127", synthetic, "UTC");
    const capped = (await invoke(definitions(env), "meeting_agenda", {
      meeting: "127",
    })) as any;
    expect(capped.sessions).toHaveLength(100);
    expect(capped.truncated).toBe(true);
    expect(capped.reason).toContain("100");
    // A 50-group call followed by a second call reuses the single cached agenda.json fetch.
    const fifty = Array.from({ length: 50 }, (_, i) => `wg${i}`);
    const first = (await invoke(definitions(env), "meeting_agenda", {
      meeting: "127",
      groups: fifty,
    })) as any;
    const second = (await invoke(definitions(env), "meeting_agenda", {
      meeting: "127",
      groups: ["wg0", "wg1"],
    })) as any;
    expect(first.sessions).toHaveLength(50);
    expect(second.sessions).toHaveLength(2);
  });
  it("runs meeting_agenda inside code mode execute", async () => {
    mockMeeting();
    const response = await rpc("tools/call", {
      name: "execute",
      arguments: {
        code: 'async () => ietf.call("meeting_agenda", { meeting: "124", groups: ["ace"] })',
      },
    });
    expect(response.body.result.isError).not.toBe(true);
    const parsed = JSON.parse(response.body.result.content[0].text);
    expect(parsed.sessions).toEqual([
      {
        group: "ace",
        name: "Authentication and Authorization for Constrained Environments",
        start: "2025-11-03T17:00:00Z",
        duration: "1:00:00",
        room: "Notre Dame",
        bof: false,
        agenda: "https://datatracker.ietf.org/meeting/124/materials/agenda-124-ace-00",
      },
    ]);
  });
});

function mockVectorize() {
  const store = new Map<
    string,
    {
      namespace: string;
      values: number[];
      metadata: Record<string, string | number | boolean>;
    }
  >();
  const queryCalls: VectorizeQueryOptions[] = [];
  let failDelete = false;
  let failQuery = false;
  const match = (
    meta: Record<string, string | number | boolean>,
    filter?: VectorizeVectorMetadataFilter,
  ) =>
    !filter ||
    Object.entries(filter).every(([k, cond]) => {
      const v = meta[k];
      const ops = cond as Record<string, unknown>;
      if ("$eq" in ops && String(v).slice(0, 64) !== String(ops.$eq).slice(0, 64)) return false;
      if ("$gte" in ops && !(typeof v === "number" && v >= Number(ops.$gte))) return false;
      if ("$lte" in ops && !(typeof v === "number" && v <= Number(ops.$lte))) return false;
      return true;
    });
  const index = {
    upsert: async (vectors: VectorizeVector[]) => {
      for (const v of vectors) {
        if (v.id.length > 64) throw new Error("Vector ID exceeds 64 bytes");
        store.set(v.id, {
          namespace: v.namespace ?? "",
          values: Array.from(v.values as number[]),
          metadata: (v.metadata ?? {}) as Record<string, string | number | boolean>,
        });
      }
      return { count: vectors.length, ids: vectors.map((v) => v.id) };
    },
    deleteByIds: async (ids: string[]) => {
      if (failDelete) throw new Error("deleteByIds failed");
      for (const id of ids) store.delete(id);
      return { count: ids.length, ids };
    },
    query: async (vector: number[], options?: VectorizeQueryOptions) => {
      if (failQuery) throw new Error("Vectorize query failed");
      queryCalls.push(options ?? {});
      const topK = options?.topK ?? 5;
      if (options?.returnMetadata && topK > 50) throw new Error(`topK ${topK} exceeds 50`);
      const matches = [...store.entries()]
        .filter(
          ([, e]) =>
            (!options?.namespace || e.namespace === options.namespace) &&
            match(e.metadata, options?.filter),
        )
        .map(([id, e]) => ({
          id,
          score: e.values.reduce((s, x, i) => s + x * (vector[i] ?? 0), 0),
          metadata: options?.returnMetadata === "all" ? e.metadata : undefined,
        }))
        .sort((a, b) => b.score - a.score)
        .slice(0, topK);
      return { count: matches.length, matches };
    },
  } as unknown as VectorizeIndex;
  return {
    index,
    store,
    queryCalls,
    fail: (opts: { delete?: boolean; query?: boolean }) => {
      if (opts.delete !== undefined) failDelete = opts.delete;
      if (opts.query !== undefined) failQuery = opts.query;
    },
  };
}

function fakeVec(text: string): number[] {
  const v = Array(384).fill(0);
  const t = text.toLowerCase();
  v[0] = t.includes("cache") ? 0.9 : 0.1;
  v[1] = t.includes("security") ? 0.9 : 0.1;
  v[2] = 0.2;
  const n = Math.hypot(v[0], v[1], v[2]);
  return v.map((x) => x / n);
}

async function seedPublished(
  state: DurableObjectState,
  corpus: string,
  version: string,
  docs: {
    id: string;
    kind: string;
    text: string;
    date: string;
    title?: string;
    url?: string;
    author?: string;
    thread?: string;
    metadata?: Record<string, unknown>;
  }[],
) {
  state.storage.sql.exec(
    "CREATE TABLE IF NOT EXISTS publication (version TEXT PRIMARY KEY, published TEXT)",
  );
  state.storage.sql.exec("DELETE FROM publication");
  state.storage.sql.exec("INSERT INTO publication VALUES (?,?)", version, new Date().toISOString());
  for (const prev of state.storage.sql
    .exec<{ rowid: number; title: string; text: string }>(
      "SELECT rowid, title, text FROM documents",
    )
    .toArray()) {
    state.storage.sql.exec(
      "INSERT INTO search_fts(search_fts, rowid, title, text) VALUES('delete', ?, ?, ?)",
      prev.rowid,
      prev.title,
      prev.text,
    );
  }
  state.storage.sql.exec("DELETE FROM documents");
  for (const d of docs) {
    const h = await sha256(new TextEncoder().encode(d.text));
    const title = d.title ?? d.id;
    const row = state.storage.sql
      .exec<{ rowid: number }>(
        "INSERT INTO documents VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?) RETURNING rowid",
        version,
        d.id,
        d.kind,
        title,
        d.text,
        d.url ?? `https://example.org/${d.id}`,
        d.date,
        d.author ?? "Alice",
        d.thread ?? "",
        "",
        "",
        "[]",
        JSON.stringify(d.metadata ?? {}),
        h,
      )
      .one();
    state.storage.sql.exec(
      "INSERT INTO search_fts(rowid, title, text) VALUES (?,?,?)",
      row.rowid,
      title,
      d.text,
    );
  }
  await state.storage.put("job", {
    id: version,
    state: "done",
    started: new Date().toISOString(),
    finished: new Date().toISOString(),
    completed: 1,
    config: { name: corpus },
  });
}

describe("semantic search", () => {
  it("indexes active docs in idle alarm, sweeps old vectors with zero orphans, and retries failed deletes", async () => {
    const vec = mockVectorize();
    const ai = {
      run: async (_m: string, a: { text: string[]; pooling?: string }) => {
        expect(a.pooling).toBe(POOLING);
        return { data: a.text.map(fakeVec) };
      },
    } as unknown as Ai;
    const upstream = {
      idFromName: (n: string) => n,
      get: () => ({
        embeddings: async (texts: string[]) =>
          (
            (await ai.run("@cf/baai/bge-small-en-v1.5", {
              text: texts,
              pooling: POOLING,
            })) as { data: number[][] }
          ).data,
      }),
    } as unknown as DurableObjectNamespace;

    const stub = env.CORPUS.get(env.CORPUS.idFromName("sem-life"));
    const out = await runInDurableObject(stub, async (_inst, state) => {
      const corpus = new Corpus(state, {
        ...env,
        AI: ai,
        VECTORS: vec.index,
        EMBEDDINGS: "on",
        UPSTREAM: upstream,
      });
      await seedPublished(state, "sem-life", "v1", [
        {
          id: "rfcs/rfc9111",
          kind: "rfcs",
          text: "\n\n1. Intro\nHTTP cache\n2. Security\nSecrets.",
          date: "2022-06-01",
        },
        { id: "people/1", kind: "people", text: "Alice", date: "" },
        { id: "pulls/r/1", kind: "pulls", text: "PR", date: "2025-01-01" },
      ]);
      const before = corpus.overview().indexing;
      await corpus.alarm();
      const after = corpus.overview().indexing;
      const v1Ids = [...vec.store.entries()]
        .filter(([, v]) => v.namespace === "sem-life")
        .map(([k]) => k);

      await seedPublished(state, "sem-life", "v2", [
        {
          id: "rfcs/rfc9111",
          kind: "rfcs",
          text: "1. Intro\nUpdated cache rules.",
          date: "2022-06-01",
        },
      ]);
      vec.fail({ delete: true });
      await expect(corpus.alarm()).rejects.toThrow("deleteByIds failed");
      const rowsDuringFail = state.storage.sql
        .exec<{ n: number }>("SELECT count(*) n FROM vectors")
        .one().n;

      vec.fail({ delete: false });
      await corpus.alarm();
      return {
        before,
        after,
        v1Ids,
        rowsDuringFail,
        v2Ids: [...vec.store.entries()]
          .filter(([, v]) => v.namespace === "sem-life")
          .map(([k]) => k),
        rows: state.storage.sql
          .exec<{ id: string; chunks: number }>("SELECT id, chunks FROM vectors")
          .toArray(),
      };
    });

    expect(out.before).toEqual({ indexed: 0, eligible: 1 });
    expect(out.after).toEqual({ indexed: 1, eligible: 1 });
    expect(out.v1Ids).toHaveLength(2);
    expect(out.rowsDuringFail).toBe(1);
    for (const id of out.v1Ids) expect(out.v2Ids).not.toContain(id);
    expect(out.v2Ids).toHaveLength(1);
    expect(out.rows).toEqual([{ id: "rfcs/rfc9111", chunks: 1 }]);
  });

  it("pre-filters, caps topK <= 50, uses 1 DO RPC, and handles callers and fallbacks", async () => {
    const vec = mockVectorize();
    const aiQueries: { text: string[]; pooling?: string }[] = [];
    let failAi = false;
    const ai = {
      run: async (_m: string, a: { text: string[]; pooling?: string }) => {
        if (failAi) throw new Error("AI outage");
        aiQueries.push(a);
        return { data: a.text.map(fakeVec) };
      },
    } as unknown as Ai;

    const rfcBody =
      "\n\n1. Introduction\nHTTP cache rules apply here.\n2. Security\nDo not cache private secrets.";
    const rfcStub = env.CORPUS.get(env.CORPUS.idFromName("rfcs"));
    const wgStub = env.CORPUS.get(env.CORPUS.idFromName("wg-a"));
    await runInDurableObject(rfcStub, async (_i, s) =>
      seedPublished(s, "rfcs", "v1", [
        { id: "rfcs/rfc9111", kind: "rfcs", text: rfcBody, date: "2022-06-01" },
      ]),
    );
    await runInDurableObject(wgStub, async (_i, s) =>
      seedPublished(s, "wg-a", "v1", [
        {
          id: "threads/1",
          kind: "threads",
          text: "QUIC cache note",
          date: "2024-01-01",
        },
      ]),
    );

    const rpcLog: string[] = [];
    const spiedCorpus = {
      idFromName: (n: string) => env.CORPUS.idFromName(n),
      get: (id: DurableObjectId) => {
        const real = env.CORPUS.get(id) as unknown as Record<string, (...a: unknown[]) => unknown>;
        return new Proxy(
          {},
          {
            get:
              (_t, prop) =>
              (...args: unknown[]) => {
                rpcLog.push(String(prop));
                return real[String(prop)](...args);
              },
          },
        );
      },
    } as unknown as DurableObjectNamespace;
    const semEnv: Env = {
      ...env,
      AI: ai,
      VECTORS: vec.index,
      EMBEDDINGS: "on",
      CORPUS: spiedCorpus,
    };

    // Unindexed corpus falls back honestly.
    const unindexed = (await invoke(definitions(semEnv), "search_corpus", {
      corpus: "rfcs",
      query: "cache",
    })) as any;
    expect(unindexed).toMatchObject({
      mode: "lexical_fallback",
      reason: "unindexed_corpus",
      indexing: { indexed: 0, eligible: 1 },
    });

    // Populate Vectorize with 60 higher-scoring other RFCs + 2 chunks of rfc9111.
    const rfcHash = await sha256(new TextEncoder().encode(rfcBody));
    await runInDurableObject(rfcStub, async (_i, s) => {
      s.storage.sql.exec(
        "INSERT INTO vectors (id, hash, chunks, corpus) VALUES (?,?,?,?)",
        "rfcs/rfc9111",
        rfcHash,
        2,
        "rfcs",
      );
    });
    await vec.index.upsert([
      ...Array.from({ length: 60 }, (_, i) => ({
        id: `f${i}`.padEnd(64, "0"),
        namespace: "rfcs",
        values: fakeVec("cache security"),
        metadata: {
          document: `rfcs/rfc${1000 + i}`,
          hash: "other",
          kind: "rfcs",
          date: 20200101,
          startLine: 1,
          endLine: 2,
        },
      })),
      {
        id: "a".repeat(64),
        namespace: "rfcs",
        values: fakeVec("cache"),
        metadata: {
          document: "rfcs/rfc9111",
          hash: rfcHash,
          kind: "rfcs",
          date: 20220601,
          startLine: 3,
          endLine: 4,
        },
      },
      {
        id: "b".repeat(64),
        namespace: "rfcs",
        values: fakeVec("security"),
        metadata: {
          document: "rfcs/rfc9111",
          hash: rfcHash,
          kind: "rfcs",
          date: 20220601,
          startLine: 5,
          endLine: 6,
        },
      },
    ]);

    // Pre-filtered search_rfcs(limit=30): caps topK=50, 1 DO RPC, collapses duplicate chunks.
    // Repeat query "cache" reuses the cached query embedding without another AI.run call.
    rpcLog.length = 0;
    aiQueries.length = 0;
    const rfcRes = (await invoke(definitions(semEnv), "search_rfcs", {
      query: "cache",
      rfc: 9111,
      limit: 30,
    })) as any;
    expect(rfcRes.mode).toBe("semantic");
    expect(rfcRes.items).toHaveLength(1);
    expect(rfcRes.items[0]).toMatchObject({
      id: "rfcs/rfc9111",
      startLine: 3,
      endLine: 4,
      text: "1. Introduction\nHTTP cache rules apply here.",
    });
    expect(rpcLog).toEqual(["resolveChunks"]);
    expect(vec.queryCalls.at(-1)?.topK).toBe(50);
    expect(vec.queryCalls.at(-1)?.filter).toEqual({
      document: { $eq: "rfcs/rfc9111" },
    });
    expect(aiQueries).toHaveLength(0);

    // Fresh query embeds with QUERY_PREFIX (also works via vendored-skill alias search_rfc_text).
    await invoke(definitions(semEnv), "search_rfc_text", {
      query: "cache rules",
      rfc: 9111,
      limit: 5,
    });
    expect(aiQueries[0].text[0].startsWith(QUERY_PREFIX)).toBe(true);

    // find_related: no query prefix, excludes self.
    aiQueries.length = 0;
    const related = (await invoke(definitions(semEnv), "find_related", {
      corpus: "rfcs",
      id: "rfcs/rfc9111",
    })) as any;
    expect(aiQueries[0].text[0].startsWith(QUERY_PREFIX)).toBe(false);
    expect(related.items).toEqual([]);

    // search_corpus with sort='date' sorts chronologically and surfaces partially_indexed.
    const h2 = await sha256(new TextEncoder().encode("Earlier cache note"));
    await runInDurableObject(rfcStub, async (_i, s) => {
      const row = s.storage.sql
        .exec<{ rowid: number }>(
          "INSERT INTO documents VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?) RETURNING rowid",
          "v1",
          "threads/early",
          "threads",
          "Early",
          "Earlier cache note",
          "https://example.org/e",
          "2020-01-01",
          "Bob",
          "",
          "",
          "",
          "[]",
          "{}",
          h2,
        )
        .one();
      s.storage.sql.exec(
        "INSERT INTO search_fts(rowid, title, text) VALUES (?,?,?)",
        row.rowid,
        "Early",
        "Earlier cache note",
      );
    });
    await vec.index.upsert([
      {
        id: "c".repeat(64),
        namespace: "rfcs",
        values: fakeVec("cache"),
        metadata: {
          document: "threads/early",
          hash: h2,
          kind: "threads",
          date: 20200101,
          startLine: 1,
          endLine: 1,
        },
      },
    ]);
    const topic = (await invoke(definitions(semEnv), "search_corpus", {
      corpus: "rfcs",
      query: "cache",
      sort: "date",
    })) as any;
    expect(topic).toMatchObject({
      mode: "semantic",
      reason: "partially_indexed",
      indexing: { indexed: 1, eligible: 2 },
    });
    expect(topic.items.map((x: any) => x.id)).toEqual(["threads/early", "rfcs/rfc9111"]);

    // Fallbacks vs DO error propagation.
    failAi = true;
    expect(
      await invoke(definitions(semEnv), "search_corpus", {
        corpus: "rfcs",
        query: "uncached failure query",
      }),
    ).toMatchObject({ mode: "lexical_fallback", reason: "embed_failed" });
    failAi = false;

    vec.fail({ query: true });
    expect(
      await invoke(definitions(semEnv), "search_corpus", {
        corpus: "rfcs",
        query: "cache",
      }),
    ).toMatchObject({ mode: "lexical_fallback", reason: "vectorize_failed" });
    vec.fail({ query: false });

    expect(
      await invoke(definitions({ ...env, EMBEDDINGS: "off" }), "search_corpus", {
        corpus: "rfcs",
        query: "cache",
      }),
    ).toMatchObject({ mode: "lexical_fallback", reason: "disabled" });

    await expect(
      invoke(definitions(semEnv), "search_corpus", {
        corpus: "never-gathered",
        query: "cache",
      }),
    ).rejects.toThrow(/No published snapshot/);
  });
});

describe("RFC Editor queue and recent drafts", () => {
  it("enriches draft_status with RFC Editor queue data and filters rfc_editor_queue", async () => {
    fetchMock
      .get("https://datatracker.ietf.org")
      .intercept({
        path: "/api/v1/doc/document/?limit=100&name=draft-ietf-httpbis-foo",
      })
      .reply(
        200,
        JSON.stringify({
          objects: [{ name: "draft-ietf-httpbis-foo", rev: "09" }],
        }),
      );
    fetchMock
      .get("https://queue.rfc-editor.org")
      .intercept({ path: "/api/v1/queue/index.json" })
      .reply(
        200,
        JSON.stringify({
          timestampIso: "2026-12-06T07:00:00Z",
          items: [
            {
              name: "draft-ietf-httpbis-foo",
              rev: "09",
              rfcNumber: 10099,
              title: "Foo Extension",
              stream: "ietf",
              group: "httpbis",
              stdLevel: "ps",
              disposition: "in_progress",
              clusters: [405],
              enqueuedAtIso: "2026-11-01T00:00:00Z",
              finalApprovalCounts: { approved: 1, total: 2 },
              assignmentsByRoles: [
                {
                  role: "blocked",
                  blockingReasons: [{ reason: { name: "Waiting for Action Holder" } }],
                },
              ],
            },
          ],
        }),
      );
    const defs = definitions(env);
    const status = (await invoke(defs, "draft_status", {
      name: "draft-ietf-httpbis-foo-09",
    })) as any;
    expect(status.rfcEditorQueue).toMatchObject({
      name: "draft-ietf-httpbis-foo",
      rfcNumber: 10099,
      assignments: ["blocked"],
      blockingReasons: ["Waiting for Action Holder"],
      finalApprovals: { approved: 1, total: 2 },
    });
    // Second call reuses the cached queue/index.json fetch.
    const queue = (await invoke(defs, "rfc_editor_queue", {
      group: "httpbis",
      cluster: 405,
    })) as any;
    expect(queue.total).toBe(1);
    expect(queue.items[0].rfcNumber).toBe(10099);
  });

  it("queries live recent_drafts and gathers a recentDays corpus", async () => {
    const today = new Date().toISOString().slice(0, 10);
    const cutoff = new Date(Date.now() - 7 * 86400_000).toISOString().slice(0, 10);
    const payload = JSON.stringify({
      objects: [
        {
          name: "draft-test-recent",
          rev: "00",
          title: "Recent Test Draft",
          submission_date: today,
          pages: 10,
          abstract: "Testing recent draft indexing.",
        },
      ],
    });
    fetchMock
      .get("https://datatracker.ietf.org")
      .intercept({
        path: `/api/v1/submit/submission/?limit=50&order_by=-id&rev=00&state=posted&submission_date__gte=${cutoff}`,
      })
      .reply(200, payload);
    const liveRecent = (await invoke(definitions(env), "recent_drafts", {
      days: 7,
      newOnly: true,
    })) as any;
    expect(liveRecent.items[0]).toMatchObject({
      name: "draft-test-recent",
      rev: "00",
      title: "Recent Test Draft",
    });

    fetchMock
      .get("https://datatracker.ietf.org")
      .intercept({
        path: `/api/v1/submit/submission/?limit=100&order_by=-id&state=posted&submission_date__gte=${cutoff}`,
      })
      .reply(200, payload);
    fetchMock
      .get("https://www.ietf.org")
      .intercept({ path: "/archive/id/draft-test-recent-00.txt" })
      .reply(200, "1. Intro\nFresh recent draft body.", {
        headers: { "content-type": "text/plain" },
      });
    const c = corpusClient(env, "recent-test");
    await c.start({ name: "recent-test", recentDays: 7, refreshHours: 24 });
    const stub = env.CORPUS.get(env.CORPUS.idFromName("recent-test"));
    for (let i = 0; i < 4; i++) await runDurableObjectAlarm(stub);
    expect((await c.status()).job).toMatchObject({ state: "done" });
    expect((await c.search("Fresh recent")).items[0].id).toBe("drafts/draft-test-recent-00");
  });
});

describe("audit hardening", () => {
  it("strips Authorization on cross-origin redirects and enforces the 8 MiB fetch body cap", async () => {
    const stub = env.UPSTREAM.get(env.UPSTREAM.idFromName("redirect-test"));
    const seenHeaders: Record<string, string | undefined>[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const h = new Headers(init?.headers);
      seenHeaders.push({ url, auth: h.get("authorization") ?? undefined });
      if (url === "https://api.github.com/repos/o/r/issues")
        return new Response(null, {
          status: 302,
          headers: {
            location: "https://raw.githubusercontent.com/o/r/main/x.txt",
          },
        });
      if (url === "https://raw.githubusercontent.com/o/r/main/x.txt")
        return new Response("ok", { status: 200 });
      if (url === "https://www.ietf.org/huge.txt")
        return new Response(new Uint8Array(8 * 1024 * 1024 + 1), {
          status: 200,
        });
      throw new Error(`Unexpected URL: ${url}`);
    });
    const out = await runInDurableObject(stub, async (_inst, state) => {
      const sf = new SharedFetch(state, { ...env, GITHUB_TOKEN: "secret-tok" });
      const ok = await sf.get("https://api.github.com/repos/o/r/issues", "text/plain", 60);
      let capError = "";
      try {
        await sf.get("https://www.ietf.org/huge.txt", "text/plain", 60);
      } catch (e) {
        capError = String(e);
      }
      return { body: ok.body, capError };
    });
    expect(out.body).toBe("ok");
    expect(seenHeaders[0].auth).toBe("Bearer secret-tok");
    expect(seenHeaders[1].auth).toBeUndefined();
    expect(out.capError).toContain("8 MiB");
  });

  it("fixes discover multi-word queries, unindexed kinds, unpublished search, draft prefix matching, seeded topics/people, public since, and rfc.fyi outages", async () => {
    const defs = definitions(env);
    expect(discover(defs, "meeting agenda").map((d) => d.name)).toContain("meeting_agenda");
    expect(discover(defs, "rfc queue").map((d) => d.name)).toContain("rfc_editor_queue");
    expect(discover(defs, "draft authors").map((d) => d.name)).toContain("draft_authors");

    // Public start_gather schema rejects unknown keys like since so anonymous callers cannot pin a window.
    expect(() =>
      defs.start_gather.schema.parse({
        name: "httpbis",
        since: "2099-01-01",
      }),
    ).toThrow();

    // Unpublished corpus throws on lexical search instead of returning silent [].
    await expect(invoke(defs, "find_efforts", { query: "http" })).rejects.toThrow(
      /No published snapshot/,
    );

    // Batch indexing, unindexed kind fallback, draft prefix isolation, seeded topics & people note.
    const vec = mockVectorize();
    const embedBatches: number[] = [];
    const ai = {
      run: async (_m: string, a: { text: string[] }) => {
        embedBatches.push(a.text.length);
        return { data: a.text.map(fakeVec) };
      },
    } as unknown as Ai;
    const upstream = {
      idFromName: (n: string) => n,
      get: () => ({
        embeddings: async (texts: string[]) =>
          (
            (await ai.run("@cf/baai/bge-small-en-v1.5", { text: texts })) as {
              data: number[][];
            }
          ).data,
      }),
    } as unknown as DurableObjectNamespace;

    const stub = env.CORPUS.get(env.CORPUS.idFromName("hardening-wg"));
    await runInDurableObject(stub, async (_inst, state) => {
      const corpus = new Corpus(state, {
        ...env,
        AI: ai,
        VECTORS: vec.index,
        EMBEDDINGS: "on",
        UPSTREAM: upstream,
      });
      await seedPublished(state, "hardening-wg", "v1", [
        {
          id: "threads/1",
          kind: "threads",
          text: "Cache thread one",
          date: "2026-01-01",
        },
        {
          id: "threads/2",
          kind: "threads",
          text: "Cache thread two",
          date: "2026-01-02",
        },
        {
          id: "pulls/o/r/1",
          kind: "pulls",
          text: "Fix cache PR body",
          date: "2026-01-03",
        },
        {
          id: "drafts/draft-foo-02",
          kind: "drafts",
          text: "Right draft body",
          date: "2026-01-04",
        },
        {
          id: "drafts/draft-foo-extra-00",
          kind: "drafts",
          text: "Sibling draft body",
          date: "2026-01-05",
        },
      ]);
      state.storage.sql.exec(
        "INSERT INTO documents VALUES ('v1','topics/0','topics','Cache','Terms: cache','','2026-01-01','','','','','[]',?,'h')",
        JSON.stringify({
          size: 2,
          terms: ["cache"],
          exemplars: ["threads/1", "threads/2"],
        }),
      );
      await corpus.alarm();
      expect(corpus.overview().indexing).toEqual({ indexed: 4, eligible: 4 });
    });
    // All 4 eligible docs fit in one batched embed() call (followed by compact _router sync).
    expect(embedBatches[0]).toBe(4);

    const semDefs = definitions({
      ...env,
      AI: ai,
      VECTORS: vec.index,
      EMBEDDINGS: "on",
    });
    const prSearch = (await invoke(semDefs, "search_corpus", {
      corpus: "hardening-wg",
      kind: "pulls",
      query: "cache",
    })) as any;
    expect(prSearch).toMatchObject({
      mode: "lexical_fallback",
      reason: "unindexed_kind",
    });
    expect(prSearch.items.map((x: any) => x.id)).toEqual(["pulls/o/r/1"]);

    const draft = (await invoke(semDefs, "get_draft", {
      corpus: "hardening-wg",
      id: "draft-foo",
    })) as any;
    expect(draft.id).toBe("drafts/draft-foo-02");
    expect(draft.text).toBe("Right draft body");

    const topics = (await invoke(semDefs, "list_topics", {
      corpus: "hardening-wg",
    })) as any;
    expect(topics.items[0].sampleMembers).toEqual(["threads/1", "threads/2"]);

    const people = (await invoke(semDefs, "find_person", {
      corpus: "hardening-wg",
      query: "Alice",
    })) as any;
    expect(people.reason).toBe("no_people_records");

    // get_rfc_info returns RFC Editor metadata with graphError if rfc.fyi is down.
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 7_200_000);
    fetchMock
      .get("https://www.rfc-editor.org")
      .intercept({ path: "/rfc/rfc9110.json" })
      .reply(200, JSON.stringify({ title: "HTTP Semantics" }));
    fetchMock
      .get("https://rfc.fyi")
      .intercept({ path: "/var/refs.json" })
      .reply(503, "Service Unavailable");
    fetchMock
      .get("https://rfc.fyi")
      .intercept({ path: "/var/refs.json" })
      .reply(503, "Service Unavailable");
    fetchMock
      .get("https://rfc.fyi")
      .intercept({ path: "/var/refs.json" })
      .reply(503, "Service Unavailable");
    const rfcInfo = (await invoke(defs, "get_rfc_info", { rfc: 9110 })) as any;
    expect(rfcInfo).toMatchObject({
      title: "HTTP Semantics",
      references: null,
      citedBy: null,
    });
    expect(rfcInfo.graphError).toContain("503");

    // publishJob clears completed tasks after a gather finishes.
    await gather("tasks-cleanup-test");
    const remainingTasks = await runInDurableObject(
      env.CORPUS.get(env.CORPUS.idFromName("tasks-cleanup-test")),
      async (_inst, state) =>
        state.storage.sql.exec<{ n: number }>("SELECT count(*) n FROM tasks").one().n,
    );
    expect(remainingTasks).toBe(0);
  });

  it("sets cache, content-type, security, and conditional/HEAD/OPTIONS headers across routes", async () => {
    const landing = await worker.fetch(new Request("https://test/"), env);
    expect(landing.status).toBe(200);
    expect(landing.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(landing.headers.get("vary")).toBe("Accept");
    expect(landing.headers.get("cache-control")).toContain("public");
    expect(landing.headers.get("cdn-cache-control")).toContain("max-age=3600");
    expect(landing.headers.get("x-content-type-options")).toBe("nosniff");
    const etag = landing.headers.get("etag")!;
    const lastMod = landing.headers.get("last-modified")!;
    expect(etag).toMatch(/^"[0-9a-f]{8}-\d+"$/);
    expect(Number.isNaN(Date.parse(lastMod))).toBe(false);
    const landingBody = await landing.text();
    expect(Number(landing.headers.get("content-length"))).toBe(
      new TextEncoder().encode(landingBody).byteLength,
    );
    expect(landingBody).toContain('href="/style.css"');
    expect(landingBody).toContain(
      'property="og:image" content="https://ietf-mcp.thibmeu.com/og.png"',
    );
    expect(landingBody).toContain('name="description"');
    expect(landingBody).toContain("https://github.com/thibmeu/ietf-mcp-worker");
    expect(landingBody).toContain("https://ietf-mcp.thibmeu.com/mcp");

    // Accept: text/markdown serves concise agent-ready Markdown with distinct ETag and Vary: Accept.
    const mdLanding = await worker.fetch(
      new Request("https://test/", {
        headers: { accept: "text/markdown, text/html;q=0.9" },
      }),
      env,
    );
    expect(mdLanding.status).toBe(200);
    expect(mdLanding.headers.get("content-type")).toBe("text/markdown; charset=utf-8");
    expect(mdLanding.headers.get("vary")).toBe("Accept");
    expect(mdLanding.headers.get("etag")).not.toBe(etag);
    expect(mdLanding.headers.get("content-security-policy")).toBe(
      "default-src 'none'; frame-ancestors 'none'",
    );
    const mdBody = await mdLanding.text();
    expect(mdBody).toContain("# IETF MCP");
    expect(mdBody).toContain("https://ietf-mcp.thibmeu.com/mcp");
    // Respects q=0 exclusion on text/markdown.
    const mdExcluded = await worker.fetch(
      new Request("https://test/", {
        headers: { accept: "text/markdown;q=0, text/html" },
      }),
      env,
    );
    expect(mdExcluded.headers.get("content-type")).toBe("text/html; charset=utf-8");

    const og = await worker.fetch(new Request("https://test/og.png"), env);
    expect(og.status).toBe(200);
    expect(og.headers.get("content-type")).toBe("image/png");
    expect(og.headers.get("cache-control")).toContain("public");
    const ogBytes = new Uint8Array(await og.arrayBuffer());
    expect(Array.from(ogBytes.slice(0, 4))).toEqual([0x89, 0x50, 0x4e, 0x47]);

    const css = await worker.fetch(new Request("https://test/style.css"), env);
    expect(css.status).toBe(200);
    expect(css.headers.get("content-type")).toBe("text/css; charset=utf-8");
    expect(css.headers.get("cache-control")).toContain("public");
    expect(css.headers.get("etag")).toMatch(/^"[0-9a-f]{8}-\d+"$/);
    expect(await css.text()).toContain("JetBrains Mono");

    const headLanding = await worker.fetch(new Request("https://test/", { method: "HEAD" }), env);
    expect(headLanding.status).toBe(200);
    expect(headLanding.headers.get("etag")).toBe(etag);
    expect(headLanding.headers.get("last-modified")).toBe(lastMod);
    expect(await headLanding.text()).toBe("");

    const condEtag = await worker.fetch(
      new Request("https://test/", {
        headers: { "if-none-match": `W/${etag}` },
      }),
      env,
    );
    expect(condEtag.status).toBe(304);
    expect(condEtag.headers.get("etag")).toBe(etag);
    expect(condEtag.headers.get("cdn-cache-control")).toContain("max-age=3600");

    // Per RFC 9110 §13.1.3, non-matching If-None-Match overrides matching If-Modified-Since.
    const inmPriority = await worker.fetch(
      new Request("https://test/", {
        headers: { "if-none-match": '"other"', "if-modified-since": lastMod },
      }),
      env,
    );
    expect(inmPriority.status).toBe(200);

    const condIms = await worker.fetch(
      new Request("https://test/", {
        headers: { "if-modified-since": lastMod },
      }),
      env,
    );
    expect(condIms.status).toBe(304);

    const optLanding = await worker.fetch(new Request("https://test/", { method: "OPTIONS" }), env);
    expect(optLanding.status).toBe(204);
    expect(optLanding.headers.get("allow")).toBe("GET, HEAD, OPTIONS");

    const postLanding = await worker.fetch(new Request("https://test/", { method: "POST" }), env);
    expect(postLanding.status).toBe(405);
    expect(postLanding.headers.get("allow")).toBe("GET, HEAD, OPTIONS");

    // /health is never cached and supports GET, HEAD, OPTIONS.
    const health = await worker.fetch(new Request("https://test/health"), env);
    expect(health.status).toBe(200);
    expect(health.headers.get("content-type")).toBe("application/json");
    expect(health.headers.get("cache-control")).toBe("no-store");
    expect(health.headers.get("x-content-type-options")).toBe("nosniff");
    const headHealth = await worker.fetch(
      new Request("https://test/health", { method: "HEAD" }),
      env,
    );
    expect(headHealth.status).toBe(200);
    expect(await headHealth.text()).toBe("");
    const postHealth = await worker.fetch(
      new Request("https://test/health", { method: "POST" }),
      env,
    );
    expect(postHealth.status).toBe(405);
    expect(postHealth.headers.get("allow")).toBe("GET, HEAD, OPTIONS");

    // Stateless /mcp rejects GET with 405 + Allow: POST, OPTIONS and sets Cache-Control: no-store.
    const getMcp = await worker.fetch(
      new Request("https://test/mcp", {
        headers: { accept: "text/event-stream" },
      }),
      env,
    );
    expect(getMcp.status).toBe(405);
    expect(getMcp.headers.get("allow")).toBe("POST, OPTIONS");
    expect(getMcp.headers.get("cache-control")).toBe("no-store");
    expect(getMcp.headers.get("content-type")).toBe("application/problem+json");
    expect(await getMcp.json()).toMatchObject({
      type: "about:blank",
      title: "Method Not Allowed",
      status: 405,
      instance: "/mcp",
    });
    expect(getMcp.headers.get("access-control-allow-origin")).toBe("*");

    const optMcp = await worker.fetch(new Request("https://test/mcp", { method: "OPTIONS" }), env);
    expect(optMcp.status).toBe(204);
    expect(optMcp.headers.get("allow")).toBe("POST, OPTIONS");
    expect(optMcp.headers.get("access-control-allow-methods")).toBe("POST, OPTIONS");

    // Authenticated /admin/* sets Cache-Control: no-store and Allow: POST, OPTIONS on OPTIONS/405.
    const adminCtx = {
      access: {
        aud: "a",
        getIdentity: async () => ({ email: "op@example.com" }),
      },
    } as unknown as ExecutionContext;
    const getAdmin = await adminWorker.fetch(new Request("https://test/admin/stop"), env, adminCtx);
    expect(getAdmin.status).toBe(405);
    expect(getAdmin.headers.get("allow")).toBe("POST, OPTIONS");
    expect(getAdmin.headers.get("cache-control")).toBe("no-store");
    const optAdmin = await adminWorker.fetch(
      new Request("https://test/admin/stop", { method: "OPTIONS" }),
      env,
      adminCtx,
    );
    expect(optAdmin.status).toBe(204);
    expect(optAdmin.headers.get("allow")).toBe("POST, OPTIONS");
    expect(optAdmin.headers.get("access-control-allow-origin")).toBeNull();

    // Observatory security headers and HTTP -> HTTPS 301 redirect (preserving localhost).
    expect(landing.headers.get("content-security-policy")).toBe(
      "default-src 'none'; style-src 'self' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; form-action 'self'; frame-ancestors 'none'",
    );
    expect(health.headers.get("content-security-policy")).toBe(
      "default-src 'none'; frame-ancestors 'none'",
    );
    expect(landing.headers.get("strict-transport-security")).toBe(
      "max-age=63072000; includeSubDomains",
    );
    expect(landing.headers.get("x-frame-options")).toBe("DENY");
    expect(landing.headers.get("referrer-policy")).toBe("no-referrer");
    const httpRedir = await worker.fetch(new Request("http://ietf-mcp.thibmeu.com/health"), env);
    expect(httpRedir.status).toBe(301);
    expect(httpRedir.headers.get("location")).toBe("https://ietf-mcp.thibmeu.com/health");
    expect(httpRedir.headers.get("cache-control")).toBe("no-store");
    const localHttp = await worker.fetch(new Request("http://localhost:8787/health"), env);
    expect(localHttp.status).toBe(200);
  });

  it("supports public gathering of archived IETF mailing lists like ai-in-standards", async () => {
    const dt = fetchMock.get("https://datatracker.ietf.org");
    dt.intercept({
      path: "/api/v1/group/group/?acronym=ai-in-standards&limit=100",
    }).reply(200, JSON.stringify({ objects: [] }));
    fetchMock
      .get("https://mailarchive.ietf.org")
      .intercept({ path: "/api/v1/stats/msg_counts/?list=ai-in-standards" })
      .reply(200, JSON.stringify({ msg_counts: { "ai-in-standards": 69 } }));
    vi.spyOn(SharedFetch.prototype, "mail").mockResolvedValueOnce({
      epoch: "7",
      next: null,
      docs: [
        {
          id: "threads/ai-in-standards/msg1",
          kind: "threads",
          title: "AI policy draft",
          text: "Discussion on AI usage in IETF drafts.",
          url: "https://mailarchive.ietf.org/arch/msg/ai-in-standards/msg1",
          date: "2026-06-01T12:00:00Z",
          author: "Alice <alice@example.org>",
          thread: "msg1",
        },
      ],
    });
    dt.intercept({
      path: "/api/v1/person/email/?address=alice%40example.org&limit=100",
    }).reply(200, JSON.stringify({ objects: [] }));
    const job = (await invoke(definitions(env), "start_gather", {
      name: "ai-in-standards",
    })) as { state: string; config: { lists?: string[] } };
    expect(job.state).toBe("running");
    expect(job.config.lists).toEqual(["ai-in-standards"]);
    for (let i = 0; i < 4; i++) await alarm("ai-in-standards");
    const c = corpusClient(env, "ai-in-standards");
    expect((await c.status()).job).toMatchObject({ state: "done" });
    expect((await c.count({ kind: "threads" })).count).toBe(1);
    expect(
      (await corpusClient(env, "_registry").list()).find((x) => x.name === "ai-in-standards")
        ?.config,
    ).toEqual({ name: "ai-in-standards", lists: ["ai-in-standards"] });
  });

  it("emits MCP 2026-07-28 caching hints (ttlMs and cacheScope) on list and markdown resource reads", async () => {
    const publicTools = await rpc("tools/list", {});
    expect(publicTools.body.result).toMatchObject({
      ttlMs: 3_600_000,
      cacheScope: "public",
    });

    const adminCtx = {
      access: {
        aud: "a",
        getIdentity: async () => ({ email: "op@example.com" }),
      },
    } as unknown as ExecutionContext;
    const opToolsRes = await worker.fetch(
      new Request("https://test/mcp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/list",
          params: {},
        }),
      }),
      env,
      adminCtx,
    );
    const opTools = (await opToolsRes.json()) as any;
    expect(opTools.result).toMatchObject({
      ttlMs: 3_600_000,
      cacheScope: "private",
    });

    const prompts = await rpc("prompts/list", {});
    expect(prompts.body.result).toMatchObject({
      ttlMs: 86_400_000,
      cacheScope: "public",
    });

    const resources = await rpc("resources/list", {});
    expect(resources.body.result).toMatchObject({
      ttlMs: 86_400_000,
      cacheScope: "public",
    });

    const templates = await rpc("resources/templates/list", {});
    expect(templates.body.result).toMatchObject({
      ttlMs: 86_400_000,
      cacheScope: "public",
    });

    const mdSkill = await rpc("resources/read", {
      uri: "ietf-skill:///ietf-http/SKILL.md",
    });
    expect(mdSkill.body.result).toMatchObject({
      ttlMs: 86_400_000,
      cacheScope: "public",
    });
    expect(mdSkill.body.result.contents[0]).toMatchObject({
      uri: "ietf-skill:///ietf-http/SKILL.md",
      mimeType: "text/markdown",
    });
  });

  it("fixes milestones, compact projections, label aggregation, flexible IDs, batch RPC, draft collapse, discover OR fallback, vectorize_empty fallback, and grep escaping", async () => {
    const dt = fetchMock.get("https://datatracker.ietf.org");
    dt.intercept({
      path: "/api/v1/group/groupmilestone/?group__acronym=httpbis&limit=100",
    }).reply(
      200,
      JSON.stringify({
        objects: [
          {
            id: 1,
            desc: "Submit Cache Groups",
            due: "2026-06-01",
            state: "/api/v1/name/groupmilestonestatename/active/",
            resolved: "",
            docs: ["/api/v1/doc/document/draft-ietf-httpbis-cache-groups/"],
          },
        ],
      }),
    );
    dt.intercept({
      path: "/api/v1/group/groupevent/?group__acronym=httpbis&limit=50&order_by=-id",
    }).reply(
      200,
      JSON.stringify({
        objects: [
          {
            id: 10,
            time: "2026-06-01T00:00:00Z",
            type: "changed_milestone",
            desc: "x".repeat(400),
            by: "/api/v1/person/person/12345/",
          },
        ],
      }),
    );
    dt.intercept({
      path: "/api/v1/doc/documentauthor/?document__name=draft-ietf-httpbis-cache-groups&limit=100",
    }).reply(
      200,
      JSON.stringify({
        objects: [
          {
            order: 1,
            person: "/api/v1/person/person/103881/",
            email: "/api/v1/person/email/mnot@mnot.net/",
            affiliation: "Cloudflare",
            country: "AU",
          },
        ],
      }),
    );
    const defs = definitions(env);
    const ms = (await invoke(defs, "list_milestones", {
      group: "httpbis",
    })) as any;
    expect(ms.items).toEqual([
      {
        id: 1,
        desc: "Submit Cache Groups",
        due: "2026-06-01",
        state: "active",
        resolved: "",
        docs: ["draft-ietf-httpbis-cache-groups"],
      },
    ]);
    const tl = (await invoke(defs, "group_timeline", {
      group: "httpbis",
    })) as any;
    expect(tl.items[0]).toMatchObject({
      id: 10,
      type: "changed_milestone",
      by: "12345",
    });
    expect(tl.items[0].desc.length).toBe(300);
    const authors = (await invoke(defs, "draft_authors", {
      name: "draft-ietf-httpbis-cache-groups-07",
    })) as any;
    expect(authors.items).toEqual([
      {
        order: 1,
        personId: "103881",
        email: "mnot@mnot.net",
        affiliation: "Cloudflare",
        country: "AU",
      },
    ]);

    // Multi-concept discover falls back to token-count ranking when no single tool matches every token.
    const multiDiscover = discover(defs, "topic summary person").map((d) => d.name);
    expect(multiDiscover).toEqual(expect.arrayContaining(["list_topics", "find_person"]));

    // Seed a corpus with sessions, minutes, issues/labels, drafts, and RFCs.
    const wgStub = env.CORPUS.get(env.CORPUS.idFromName("fix-wg"));
    await runInDurableObject(wgStub, async (_i, s) => {
      await seedPublished(s, "fix-wg", "v1", [
        {
          id: "sessions/1",
          kind: "sessions",
          text: "huge raw json ".repeat(2000),
          date: "2025-11-01",
        },
        {
          id: "meetings/124/minutes-124-fix-wg",
          kind: "minutes",
          text: "Minutes text for 100%_test\\slash and café",
          date: "2025-11-01",
        },
        {
          id: "issues/org-repo/16",
          kind: "issues",
          text: "Issue body 16",
          date: "2026-01-01",
        },
        {
          id: "issues/org-repo/17",
          kind: "issues",
          text: "Issue body 17",
          date: "2026-01-02",
        },
        {
          id: "drafts/draft-wg-foo-00",
          kind: "drafts",
          text: "Cache policy old rev",
          date: "2026-01-01",
        },
        {
          id: "drafts/draft-wg-foo-01",
          kind: "drafts",
          text: "Cache policy new rev",
          date: "2026-02-01",
        },
      ]);
      s.storage.sql.exec(
        "UPDATE documents SET metadata=? WHERE version='v1' AND id='sessions/1'",
        JSON.stringify({
          meeting: "124",
          requested_duration: "2:00:00",
          attendees: 80,
        }),
      );
      s.storage.sql.exec(
        "UPDATE documents SET labels=? WHERE version='v1' AND id='issues/org-repo/16'",
        JSON.stringify(["bug", "editorial"]),
      );
      s.storage.sql.exec(
        "UPDATE documents SET labels=? WHERE version='v1' AND id='issues/org-repo/17'",
        JSON.stringify(["editorial"]),
      );
    });

    // read_digest(kind='sessions') projects compact metadata without dumping raw text.
    const meetings = (await invoke(defs, "read_digest", {
      corpus: "fix-wg",
      kind: "sessions",
    })) as any;
    expect(meetings.items[0]).toMatchObject({
      id: "sessions/1",
      kind: "sessions",
      date: "2025-11-01",
      url: "https://example.org/sessions/1",
      metadata: { meeting: "124", requested_duration: "2:00:00", attendees: 80 },
    });
    expect(meetings.items[0].text).toBeUndefined();

    // list_labels aggregates distinct labels with exact counts sorted by frequency.
    const labels = (await invoke(defs, "list_labels", {
      corpus: "fix-wg",
    })) as any;
    expect(labels.labels).toEqual([
      { label: "editorial", count: 2 },
      { label: "bug", count: 1 },
    ]);

    // read_minutes resolves meeting code ("124" / "ietf124") and read_file_section resolves "#16".
    expect(await invoke(defs, "read_minutes", { corpus: "fix-wg", id: "ietf124" })).toMatchObject({
      id: "meetings/124/minutes-124-fix-wg",
    });
    expect(await invoke(defs, "read_file_section", { corpus: "fix-wg", id: "#16" })).toMatchObject({
      id: "issues/org-repo/16",
      text: "Issue body 16",
    });

    // grep_corpus escapes SQL LIKE metacharacters and handles non-ASCII literals.
    expect(
      (
        (await invoke(defs, "grep_corpus", {
          corpus: "fix-wg",
          pattern: "100%_test\\slash",
        })) as any
      ).matches,
    ).toBe(1);
    expect(
      (
        (await invoke(defs, "grep_corpus", {
          corpus: "fix-wg",
          pattern: "CAFÉ",
        })) as any
      ).matches,
    ).toBe(1);

    // Repeated read-only tool calls hit the 300s edge cache with 0 DO RPCs.
    const rpcLog: string[] = [];
    const spiedCorpus = {
      idFromName: (n: string) => env.CORPUS.idFromName(n),
      get: (id: DurableObjectId) => {
        const real = env.CORPUS.get(id) as unknown as Record<string, (...a: unknown[]) => unknown>;
        return new Proxy(
          {},
          {
            get:
              (_t, prop) =>
              (...args: unknown[]) => {
                rpcLog.push(String(prop));
                return real[String(prop)](...args);
              },
          },
        );
      },
    } as unknown as DurableObjectNamespace;
    const spiedDefs = definitions({ ...env, CORPUS: spiedCorpus });
    const ov1 = await invoke(spiedDefs, "overview", { corpus: "fix-wg" });
    const ov2 = await invoke(spiedDefs, "overview", { corpus: "fix-wg" });
    expect(ov2).toEqual(ov1);
    expect(rpcLog).toEqual(["overview"]);

    // search_rfcs(mode='index') returns compact catalogue entries without full bodies.
    const rfcStub = env.CORPUS.get(env.CORPUS.idFromName("rfcs"));
    await runInDurableObject(rfcStub, async (_i, s) => {
      await seedPublished(s, "rfcs", "v1", [
        {
          id: "rfcs/rfc9111",
          kind: "rfcs",
          text: "HTTP Caching. Full RFC body ".repeat(1000),
          date: "2022-06-01",
        },
      ]);
      s.storage.sql.exec(
        "UPDATE documents SET title='HTTP Caching', metadata=? WHERE version='v1' AND id='rfcs/rfc9111'",
        JSON.stringify({
          doc_id: "RFC9111",
          status: "INTERNET STANDARD",
          pub_date: "June 2022",
          obsoleted_by: [],
          updated_by: [],
          abstract: "Defines HTTP caches.",
        }),
      );
    });
    const rfcIdx = (await invoke(defs, "search_rfcs", {
      query: "HTTP Caching",
      mode: "index",
    })) as any;
    expect(rfcIdx.items[0]).toMatchObject({
      id: "rfcs/rfc9111",
      rfc: "RFC9111",
      title: "HTTP Caching",
      status: "INTERNET STANDARD",
      abstract: "Defines HTTP caches.",
    });
    expect(rfcIdx.items[0].text).toBeUndefined();

    // Semantic search collapses duplicate draft revisions and falls back on empty Vectorize.
    const vec = mockVectorize();
    const ai = {
      run: async (_m: string, a: { text: string[] }) => ({
        data: a.text.map(fakeVec),
      }),
    } as unknown as Ai;
    const h0 = await sha256(new TextEncoder().encode("Cache policy old rev"));
    const h1 = await sha256(new TextEncoder().encode("Cache policy new rev"));
    await runInDurableObject(wgStub, async (_i, s) => {
      s.storage.sql.exec(
        "INSERT INTO vectors (id, hash, chunks, corpus) VALUES ('drafts/draft-wg-foo-00',?,1,'fix-wg'),('drafts/draft-wg-foo-01',?,1,'fix-wg')",
        h0,
        h1,
      );
    });
    const semDefs = definitions({
      ...env,
      AI: ai,
      VECTORS: vec.index,
      EMBEDDINGS: "on",
    });
    // Empty Vectorize namespace falls back to lexical with explicit vectorize_empty reason.
    const emptyFallback = (await invoke(semDefs, "search_corpus", {
      corpus: "fix-wg",
      query: "Cache policy",
    })) as any;
    expect(emptyFallback).toMatchObject({
      mode: "lexical_fallback",
      reason: "vectorize_empty",
    });
    expect(emptyFallback.items.length).toBeGreaterThan(0);

    // Populated Vectorize collapses draft-wg-foo-00 and draft-wg-foo-01 into one result.
    await vec.index.upsert([
      {
        id: "1".repeat(64),
        namespace: "fix-wg",
        values: fakeVec("Cache policy"),
        metadata: {
          document: "drafts/draft-wg-foo-01",
          hash: h1,
          kind: "drafts",
          date: 20260201,
          startLine: 1,
          endLine: 1,
        },
      },
      {
        id: "2".repeat(64),
        namespace: "fix-wg",
        values: fakeVec("Cache policy"),
        metadata: {
          document: "drafts/draft-wg-foo-00",
          hash: h0,
          kind: "drafts",
          date: 20260101,
          startLine: 1,
          endLine: 1,
        },
      },
    ]);
    const collapsed = (await invoke(semDefs, "search_corpus", {
      corpus: "fix-wg",
      query: "Cache policy",
    })) as any;
    expect(collapsed.mode).toBe("semantic");
    expect(collapsed.items).toHaveLength(1);

    // Server-Timing header is emitted on MCP responses.
    const timed = await worker.fetch(
      new Request("https://test/mcp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/list",
          params: {},
        }),
      }),
      env,
    );
    expect(timed.headers.get("server-timing")).toMatch(/^mcp;dur=\d+\.\d+$/);
  });

  it("supports meaningful IETF participation: i-d-template guidance, official agenda URL, auto-meeting, subscribeUrl, and ietf-comments formatting", async () => {
    // 1. Server instructions guide users to i-d-template, -00 problem framing, concise drafting, and ietf-comments.
    const init = await rpc("initialize", {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "test", version: "0.1.0" },
    });
    expect(init.body.result.instructions).toContain(
      "https://github.com/martinthomson/i-d-template",
    );
    expect(init.body.result.instructions).toContain("https://www.ietf.org/participate/");
    expect(init.body.result.instructions).toContain("https://www.ietf.org/process/new-work/");
    expect(init.body.result.instructions).toContain("experienced IETF");
    expect(init.body.result.instructions).toContain("-00");
    expect(init.body.result.instructions).toContain("https://github.com/mnot/ietf-comments");
    const prompts = await rpc("prompts/list", {});
    expect(prompts.body.result.prompts.map((p: any) => p.name)).toContain("ietf-comments");

    const defs = definitions(env);
    const dt = fetchMock.get("https://datatracker.ietf.org");
    const ma = fetchMock.get("https://mailarchive.ietf.org");

    // 2. meeting_agenda auto-resolves current/upcoming IETF meeting and returns official agendaUrl.
    const cutoff = new Date(Date.now() - 7 * 86400_000).toISOString().slice(0, 10);
    dt.intercept({
      path: `/api/v1/meeting/meeting/?date__gte=${cutoff}&limit=10&type=ietf`,
    }).reply(
      200,
      JSON.stringify({
        objects: [
          { number: "129", date: "2027-07-17", time_zone: "Europe/Berlin" },
          {
            number: "128",
            date: "2027-03-06",
            time_zone: "Asia/Kuala_Lumpur",
          },
        ],
      }),
    );
    dt.intercept({ path: "/meeting/128/agenda.json" }).reply(
      200,
      JSON.stringify([
        {
          objtype: "session",
          status: "sched",
          group: { acronym: "httpbis" },
          name: "HTTP",
          start: "2027-03-08T01:30:00Z",
          duration: "2:00:00",
          location: "Hall A",
          agenda: "https://datatracker.ietf.org/meeting/128/materials/agenda-128-httpbis",
        },
      ]),
    );
    const autoAgenda = (await invoke(defs, "meeting_agenda", {
      groups: ["httpbis"],
    })) as any;
    expect(autoAgenda).toMatchObject({
      meeting: "128",
      timeZone: "Asia/Kuala_Lumpur",
      agendaUrl: "https://datatracker.ietf.org/meeting/128/agenda/?show=httpbis",
      upcomingMeetingsUrl: "https://datatracker.ietf.org/meeting/upcoming",
    });

    // 3. get_group_info returns clickable subscribeUrl for W3C mailto lists, IETF Mailman lists, and standalone lists.
    dt.intercept({
      path: "/api/v1/group/group/?acronym=httpbis&limit=100",
    }).reply(
      200,
      JSON.stringify({
        objects: [
          {
            acronym: "httpbis",
            name: "HTTP",
            list_email: "ietf-http-wg@w3.org",
            list_subscribe: "ietf-http-wg-request@w3.org",
            list_archive: "https://lists.w3.org/Archives/Public/ietf-http-wg/",
          },
        ],
      }),
    );
    const httpbisInfo = (await invoke(defs, "get_group_info", {
      group: "httpbis",
    })) as any;
    expect(httpbisInfo.items[0]).toMatchObject({
      aboutUrl: "https://datatracker.ietf.org/group/httpbis/about/",
      listEmail: "ietf-http-wg@w3.org",
      subscribeUrl: "mailto:ietf-http-wg-request@w3.org?subject=subscribe",
      archiveUrl: "https://lists.w3.org/Archives/Public/ietf-http-wg/",
    });

    dt.intercept({
      path: "/api/v1/group/group/?acronym=ai-in-standards&limit=100",
    }).reply(200, JSON.stringify({ objects: [] }));
    ma.intercept({
      path: "/api/v1/stats/msg_counts/?list=ai-in-standards",
    }).reply(200, JSON.stringify({ msg_counts: { "ai-in-standards": 146 } }));
    const listInfo = (await invoke(defs, "get_group_info", {
      group: "ai-in-standards",
    })) as any;
    expect(listInfo.items[0]).toMatchObject({
      acronym: "ai-in-standards",
      kind: "mailing_list",
      listEmail: "ai-in-standards@ietf.org",
      subscribeUrl: "https://www.ietf.org/mailman/listinfo/ai-in-standards",
      archiveUrl: "https://mailarchive.ietf.org/arch/browse/ai-in-standards/",
    });

    // 4. format_ietf_comments emits valid mnot/ietf-comments Markdown and verifies > blockquotes.
    fetchMock
      .get("https://www.ietf.org")
      .intercept({ path: "/archive/id/draft-example-review-02.txt" })
      .reply(200, "1. Introduction\nClients MUST validate the token signature before reuse.\n");
    const review = (await invoke(defs, "format_ietf_comments", {
      draft: "draft-example-review-02",
      reviewer: "SECDIR",
      cc: "thibmeu",
      intro: "Not Ready; one blocking replay issue below.",
      discuss: [
        {
          title: "Replay protection missing",
          body: "> Clients MUST validate the token signature before reuse.\n\nSection 1 omits replay window bounds.",
        },
      ],
      comments: [
        {
          title: "Unmatched quote check",
          body: "> This sentence does not exist in the draft.\n\nClarify lifetime.",
        },
      ],
      nits: [{ title: "Typo", body: "s/recieve/receive/" }],
      verifyQuotes: true,
    })) as any;
    expect(review.markdown).toContain("# SECDIR comments for draft-example-review-02\nCC @thibmeu");
    expect(review.markdown).toContain("## Discuss\n\n### Replay protection missing");
    expect(review.markdown).toContain("## Comments\n\n### Unmatched quote check");
    expect(review.markdown).toContain("## Nits\n\n### Typo");
    expect(review.counts).toEqual({
      discuss: 1,
      comments: 1,
      nits: 1,
      total: 3,
    });
    expect(review.quotesChecked).toBe(2);
    expect(review.quotesUnmatched).toHaveLength(1);
    expect(review.validatorUrl).toBe("https://mnot.github.io/ietf-comments/");

    // Missing -NN revision suffix produces an explicit format warning.
    const noRev = (await invoke(defs, "format_ietf_comments", {
      draft: "draft-example-review",
      comments: [{ title: "Clarify scope", body: "State goals in Section 1." }],
    })) as any;
    expect(noRev.warnings[0]).toContain("-NN revision suffix");
  });

  it("serves Access-protected /admin HTML and /admin/analytics JSON backed by DO SQLite and Cloudflare GraphQL Analytics", async () => {
    // Unauthenticated callers are rejected with 401.
    const unauth = await adminWorker.fetch(new Request("https://test/admin"), env);
    expect(unauth.status).toBe(401);
    const unauthJson = await adminWorker.fetch(new Request("https://test/admin/analytics"), env);
    expect(unauthJson.status).toBe(401);

    const adminCtx = {
      access: {
        aud: "a",
        getIdentity: async () => ({ email: "op@example.com" }),
      },
    } as unknown as ExecutionContext;

    // Seed a registered corpus and charge 1 gather quota.
    await corpusClient(env, "_registry").register({
      name: "stats-wg",
      group: "stats-wg",
    });
    await corpusClient(env, "_registry").reserveExecution(20, "gather");
    const wgStub = env.CORPUS.get(env.CORPUS.idFromName("stats-wg"));
    await runInDurableObject(wgStub, async (_i, s) => {
      await seedPublished(s, "stats-wg", "v1", [
        {
          id: "threads/1",
          kind: "threads",
          text: "Admin metrics test body",
          date: "2026-06-01",
        },
      ]);
    });

    // Without CF_API_TOKEN, /admin still renders live DO storage, docs, and quotas cleanly.
    const htmlRes = await adminWorker.fetch(new Request("https://test/admin"), env, adminCtx);
    expect(htmlRes.status).toBe(200);
    expect(htmlRes.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(htmlRes.headers.get("cache-control")).toBe("no-store");
    const html = await htmlRes.text();
    expect(html).toContain("IETF MCP Admin");
    expect(html).toContain("stats-wg");
    expect(html).toContain("CF_API_TOKEN");

    // With CF_API_TOKEN + CF_ACCOUNT_ID, /admin/analytics queries Cloudflare GraphQL and maps objectId -> corpus name.
    const objectId = env.CORPUS.idFromName("stats-wg").toString();
    fetchMock
      .get("https://api.cloudflare.com")
      .intercept({ path: "/client/v4/graphql" })
      .reply(
        200,
        JSON.stringify({
          data: {
            viewer: {
              accounts: [
                {
                  workers: [
                    {
                      sum: { requests: 1234, errors: 2, subrequests: 456 },
                      quantiles: { cpuTimeP50: 4200, cpuTimeP99: 18500 },
                      dimensions: { status: "success" },
                    },
                  ],
                  doInv: [
                    {
                      sum: { requests: 88, errors: 1, responseBodySize: 50000 },
                      dimensions: { objectId },
                    },
                  ],
                  doPer: [
                    {
                      sum: { cpuTime: 25000 },
                      quantiles: {
                        memoryUsageBytesP50: 1000000,
                        memoryUsageBytesP99: 2000000,
                      },
                      dimensions: { objectId },
                    },
                  ],
                  doStore: [{ max: { storedBytes: 999999 } }],
                  ai: [
                    {
                      count: 42,
                      sum: { totalNeurons: 320 },
                      dimensions: { modelId: "@cf/baai/bge-small-en-v1.5" },
                    },
                  ],
                },
              ],
            },
          },
        }),
      );
    const jsonRes = await adminWorker.fetch(
      new Request("https://test/admin/analytics?days=7"),
      { ...env, CF_ACCOUNT_ID: "acct-1", CF_API_TOKEN: "tok-1" },
      adminCtx,
    );
    expect(jsonRes.status).toBe(200);
    expect(jsonRes.headers.get("content-type")).toBe("application/json");
    expect(jsonRes.headers.get("cache-control")).toBe("no-store");
    const report = (await jsonRes.json()) as any;
    expect(report.windowDays).toBe(7);
    expect(report.cloudflare.workers).toMatchObject({
      requests: 1234,
      errors: 2,
      subrequests: 456,
    });
    expect(report.cloudflare.ai).toMatchObject({ requests: 42, neurons: 320 });
    const row = report.corpora.find((c: any) => c.name === "stats-wg");
    expect(row).toMatchObject({
      name: "stats-wg",
      objectId,
      documents: 1,
      requests: 88,
      errors: 1,
      cpuTimeUs: 25000,
    });
    expect(row.dbBytes).toBeGreaterThan(0);
    expect(report.quotas.find((q: any) => q.kind === "gather")).toMatchObject({
      used: 1,
    });
  });

  it("groups read_digest kind=threads with sort/min_messages, rejects unknown args, and reads appendix subsections", async () => {
    const wgStub = env.CORPUS.get(env.CORPUS.idFromName("digest-wg"));
    await runInDurableObject(wgStub, async (_i, s) => {
      await seedPublished(s, "digest-wg", "v1", [
        {
          id: "threads/t1/1",
          kind: "threads",
          text: "First msg in busy thread",
          date: "2026-01-01T10:00:00Z",
        },
        {
          id: "threads/t1/2",
          kind: "threads",
          text: "Second msg in busy thread",
          date: "2026-01-02T10:00:00Z",
        },
        {
          id: "threads/t1/3",
          kind: "threads",
          text: "Third msg in busy thread",
          date: "2026-01-03T10:00:00Z",
        },
        {
          id: "threads/t2/1",
          kind: "threads",
          text: "Single recent msg",
          date: "2026-02-01T10:00:00Z",
        },
        {
          id: "drafts/draft-wg-app-00",
          kind: "drafts",
          text: "1. Intro\nIntro text\nAppendix A.  Examples\nTop text\nA.1.  First\nSub one\nA.2.  Second\nSub two\nAppendix B.  More\nEnd",
          date: "2026-01-15",
        },
      ]);
      s.storage.sql.exec(
        "UPDATE documents SET thread='t1', title='Busy thread', author='Alice' WHERE id='threads/t1/1'",
      );
      s.storage.sql.exec(
        "UPDATE documents SET thread='t1', title='Busy thread', author='Bob' WHERE id='threads/t1/2'",
      );
      s.storage.sql.exec(
        "UPDATE documents SET thread='t1', title='Busy thread', author='Carol' WHERE id='threads/t1/3'",
      );
      s.storage.sql.exec(
        "UPDATE documents SET thread='t2', title='Recent single', author='Dave' WHERE id='threads/t2/1'",
      );
    });

    const defs = definitions(env);
    // Default sort is recent (t2 then t1) and groups messages into threads.
    const recent = (await invoke(defs, "read_digest", {
      corpus: "digest-wg",
      kind: "threads",
    })) as any;
    expect(recent.items.map((t: any) => [t.thread, t.messages, t.participants])).toEqual([
      ["t2", 1, 1],
      ["t1", 3, 3],
    ]);

    // sort="messages" and min_messages=2 filters out t2 and ranks busiest first.
    const busy = (await invoke(defs, "read_digest", {
      corpus: "digest-wg",
      kind: "threads",
      sort: "messages",
      min_messages: 2,
    })) as any;
    expect(busy.items).toHaveLength(1);
    expect(busy.items[0]).toMatchObject({
      thread: "t1",
      subject: "Busy thread",
      messages: 3,
      participants: 3,
    });

    // Rejects thread-only options on non-thread kinds.
    await expect(
      invoke(defs, "read_digest", {
        corpus: "digest-wg",
        kind: "issues",
        min_messages: 2,
      }),
    ).rejects.toThrow(/kind='threads'/);

    // Rejects unknown arguments on invoke() and over MCP tools/call.
    await expect(
      invoke(defs, "overview", { corpus: "digest-wg", bogusArg: true }),
    ).rejects.toThrow();
    const badCall = await rpc("tools/call", {
      name: "overview",
      arguments: { corpus: "digest-wg", unknown_param: 123 },
    });
    expect(badCall.body.result.isError).toBe(true);

    // Appendix outline includes A.1 / A.2, Appendix A spans its subsections, and A.1 extracts cleanly.
    const outline = (await invoke(defs, "get_draft", {
      corpus: "digest-wg",
      id: "draft-wg-app-00",
      section: "outline",
    })) as any;
    expect(outline.outline.map((h: any) => h.section)).toEqual([
      "1",
      "Appendix A",
      "A.1",
      "A.2",
      "Appendix B",
    ]);
    const appA = (await invoke(defs, "get_draft", {
      corpus: "digest-wg",
      id: "draft-wg-app-00",
      section: "A",
    })) as any;
    expect(appA.text).toContain("A.1.  First");
    expect(appA.text).toContain("Sub two");
    expect(appA.text).not.toContain("Appendix B");
    const sub1 = (await invoke(defs, "get_draft", {
      corpus: "digest-wg",
      id: "draft-wg-app-00",
      section: "A.1",
    })) as any;
    expect(sub1.text).toContain("Sub one");
    expect(sub1.text).not.toContain("Sub two");
  });

  it("retries GitHub org-policy 403 without token and isolates unauthenticated rate limits from backoff", async () => {
    const stub = env.UPSTREAM.get(env.UPSTREAM.idFromName("gh-fallback-test"));
    const calls: { url: string; auth?: string }[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const auth = new Headers(init?.headers).get("authorization") ?? undefined;
      calls.push({ url, auth });
      if (url === "https://api.github.com/repos/org/ok/issues") {
        if (auth)
          return new Response(JSON.stringify({ message: "org forbids fine-grained PAT" }), {
            status: 403,
            headers: {
              "content-type": "application/json",
              "x-ratelimit-remaining": "4999",
            },
          });
        return new Response(JSON.stringify([{ number: 1 }]), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url === "https://api.github.com/repos/org/rl/issues") {
        if (auth)
          return new Response(JSON.stringify({ message: "org forbids fine-grained PAT" }), {
            status: 403,
            headers: {
              "content-type": "application/json",
              "x-ratelimit-remaining": "4999",
            },
          });
        return new Response(JSON.stringify({ message: "API rate limit exceeded" }), {
          status: 403,
          headers: {
            "content-type": "application/json",
            "x-ratelimit-remaining": "0",
            "x-ratelimit-reset": String(Math.floor(Date.now() / 1000) + 3600),
          },
        });
      }
      if (url === "https://api.github.com/repos/ietf-wg/other/issues")
        return new Response(JSON.stringify([{ number: 2 }]), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      throw new Error(`Unexpected URL: ${url}`);
    });
    const out = await runInDurableObject(stub, async (_inst, state) => {
      const sf = new SharedFetch(state, { ...env, GITHUB_TOKEN: "pat-tok" });
      const ok = await sf.get("https://api.github.com/repos/org/ok/issues", "application/json", 60);
      let rlError = "";
      try {
        await sf.get("https://api.github.com/repos/org/rl/issues", "application/json", 60);
      } catch (e) {
        rlError = String(e);
      }
      // Unauthenticated 403 rate limit must not lock out authenticated calls to other orgs.
      const other = await sf.get(
        "https://api.github.com/repos/ietf-wg/other/issues",
        "application/json",
        60,
      );
      return { ok: ok.body, rlError, other: other.body };
    });
    expect(JSON.parse(out.ok)).toEqual([{ number: 1 }]);
    expect(out.rlError).toContain("API rate limit exceeded");
    expect(out.rlError).toContain("[ratelimit-remaining=0]");
    expect(JSON.parse(out.other)).toEqual([{ number: 2 }]);
    expect(calls.map((c) => [c.url.split("/").slice(-2).join("/"), !!c.auth])).toEqual([
      ["ok/issues", true],
      ["ok/issues", false],
      ["rl/issues", true],
      ["rl/issues", false],
      ["other/issues", true],
    ]);
  });

  it("prioritizes official minutes over ietfminutes.org auto-minutes and reads transcripts and bluesheets", async () => {
    const stub = env.CORPUS.get(env.CORPUS.idFromName("minutes-wg"));
    await runInDurableObject(stub, async (_inst, s) => {
      await seedPublished(s, "minutes-wg", "v-min", [
        {
          id: "meetings/126/minutes-126-minutes-wg-00",
          kind: "minutes",
          text: "Official IETF 126 minutes",
          date: "2026-07-22",
        },
        {
          id: "meetings/126/auto-minutes-126-minutes-wg",
          kind: "auto-minutes",
          text: "Auto-generated IETF 126 minutes",
          date: "2026-07-22",
        },
        {
          id: "meetings/126/IETF126-MINUTES-WG-20260722.md",
          kind: "transcripts",
          text: "Speaker A: Hello from transcript",
          date: "2026-07-22",
        },
        {
          id: "meetings/126/bluesheets-126-minutes-wg-00",
          kind: "bluesheets",
          text: "Alice Example (Org)",
          date: "2026-07-22",
        },
        {
          id: "meetings/127/auto-minutes-127-minutes-wg",
          kind: "auto-minutes",
          text: "Rapid AI minutes for IETF 127",
          date: "2026-11-18",
        },
      ]);
      s.storage.sql.exec(
        "UPDATE documents SET url='https://ietfminutes.org/minutes/ietf126/minutes-wg.txt' WHERE id='meetings/126/auto-minutes-126-minutes-wg'",
      );
    });
    const defs = definitions(env);
    // Official Datatracker minutes ALWAYS win over gathered auto-minutes.
    const official = (await invoke(defs, "read_minutes", {
      corpus: "minutes-wg",
      id: "ietf126",
    })) as any;
    expect(official.id).toBe("meetings/126/minutes-126-minutes-wg-00");
    expect(official.text).toContain("Official IETF 126 minutes");
    expect(official.unofficial).toBeUndefined();

    // Explicit kind="auto-minutes", "transcripts", and "bluesheets" resolve cleanly by meeting code.
    const explicitAuto = (await invoke(defs, "read_minutes", {
      corpus: "minutes-wg",
      id: "126",
      kind: "auto-minutes",
    })) as any;
    expect(explicitAuto.unofficial).toBe(true);
    expect(explicitAuto.text).toContain("Auto-generated IETF 126 minutes");
    expect(explicitAuto.htmlUrl).toContain(".html");

    const transcript = (await invoke(defs, "read_minutes", {
      corpus: "minutes-wg",
      id: "126",
      kind: "transcripts",
    })) as any;
    expect(transcript.text).toContain("Hello from transcript");

    const bluesheet = (await invoke(defs, "read_minutes", {
      corpus: "minutes-wg",
      id: "126",
      kind: "bluesheets",
    })) as any;
    expect(bluesheet.text).toContain("Alice Example");

    // When no official minutes exist (IETF 127), falls back to auto-minutes with explicit unofficial warning.
    const fallback = (await invoke(defs, "read_minutes", {
      corpus: "minutes-wg",
      id: "127",
    })) as any;
    expect(fallback.unofficial).toBe(true);
    expect(fallback.source).toBe("ietfminutes.org");
    expect(fallback.text).toContain("Rapid AI minutes for IETF 127");
    expect(fallback.warning).toContain("Unofficial");

    // Live fallback to ietfminutes.org when neither official nor gathered auto-minutes exist (IETF 125).
    fetchMock
      .get("https://ietfminutes.org")
      .intercept({ path: "/minutes/ietf125/minutes-wg.txt" })
      .reply(200, "# MINUTES-WG\nLive ietfminutes.org markdown", {
        headers: { "content-type": "text/plain" },
      });
    const liveFallback = (await invoke(defs, "read_minutes", {
      corpus: "minutes-wg",
      id: "125",
    })) as any;
    expect(liveFallback).toMatchObject({
      unofficial: true,
      source: "ietfminutes.org",
      markdownUrl: "https://ietfminutes.org/minutes/ietf125/minutes-wg.txt",
      htmlUrl: "https://ietfminutes.org/minutes/ietf125/minutes-wg.html",
    });
    expect(liveFallback.text).toContain("Live ietfminutes.org markdown");
  });

  it("executes code mode directly in QuickJS WASM with sandbox isolation and 40-call host cap", async () => {
    const stub = env.CORPUS.get(env.CORPUS.idFromName("qjs-wg"));
    await runInDurableObject(stub, async (_i, s) => {
      await seedPublished(s, "qjs-wg", "v1", [
        { id: "threads/1", kind: "threads", text: "QuickJS sandbox test", date: "2026-06-01" },
      ]);
    });
    await corpusClient(env, "_registry").register({ name: "qjs-wg", group: "qjs-wg" });
    const callExec = async (code: string) => {
      const res = await worker.fetch(
        new Request("https://test/mcp", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: { name: "execute", arguments: { code } },
          }),
        }),
        env,
        { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext,
      );
      const body = (await res.json()) as any;
      const raw = body.result.content[0].text as string;
      let data: any = raw;
      try {
        data = JSON.parse(raw);
      } catch {
        // Plain string tool outputs (e.g. "undefined") are not JSON-encoded.
      }
      return { isError: body.result?.isError ?? false, data };
    };

    // Async function calling ietf.call + Promise.all + console.log.
    const ok = await callExec(
      `async () => {
        console.log("hi");
        const [list, ov] = await Promise.all([
          ietf.call("list_corpora", {}),
          ietf.call("overview", { corpus: "qjs-wg" }),
        ]);
        return { hasWg: list.some(c => c.name === "qjs-wg"), threads: ov.coverage.find(c => c.kind === "threads")?.documents };
      }`,
    );
    expect(ok.isError).toBe(false);
    expect(ok.data).toEqual({ result: { hasWg: true, threads: 1 }, logs: ["hi"] });

    // Bare statements work too.
    const bare = await callExec(`const x = 6 * 7; return x;`);
    expect(bare.isError).toBe(false);
    expect(bare.data).toBe(42);

    // Sandbox isolation: no network/fetch and enforces 40-call host cap.
    const noFetch = await callExec(`async () => typeof fetch`);
    expect(noFetch.data).toBe("undefined");

    const overCap = await callExec(
      `async () => { for (let i = 0; i < 42; i++) await ietf.call("list_corpora", {}); }`,
    );
    expect(overCap.isError).toBe(true);
    expect(overCap.data.error).toContain("Host call budget exhausted");

    // which_corpus counts as 10 host calls to cap DO fan-out amplification.
    const fanOut = await callExec(
      `async () => { for (let i = 0; i < 5; i++) await ietf.call("which_corpus", { query: "q" + i }); }`,
    );
    expect(fanOut.isError).toBe(true);
    expect(fanOut.data.error).toContain("Host call budget exhausted");

    // Giant and circular console.log values stay bounded and never crash the eval Worker.
    const logCap = await callExec(
      `async () => { const a = {}; a.self = a; console.log(a); const s = "A".repeat(10000); for (let i = 0; i < 20; i++) console.log(s); return "ok"; }`,
    );
    expect(logCap.isError).toBe(false);
    expect(logCap.data.result).toBe("ok");
    const totalLogChars = (logCap.data.logs as string[]).reduce((n, l) => n + l.length, 0);
    expect(totalLogChars).toBeLessThanOrEqual(32_000);

    // execute allows up to 64k characters (above the 24k cap for single direct tools).
    const big = await callExec(`async () => "x".repeat(30000)`);
    expect(big.isError).toBe(false);
    expect(typeof big.data === "string" && big.data.length).toBe(30000);
  });

  it("walks transitive reply trees in find_replies and enriches/filters structural roles", async () => {
    const stub = env.CORPUS.get(env.CORPUS.idFromName("roles-wg"));
    await runInDurableObject(stub, async (_i, s) => {
      await seedPublished(s, "roles-wg", "v1", [
        {
          id: "threads/list/<m1>",
          kind: "threads",
          text: "Root proposal on framing",
          date: "2026-01-01T10:00:00Z",
        },
        {
          id: "threads/list/<m2>",
          kind: "threads",
          text: "Child critique of framing",
          date: "2026-01-01T11:00:00Z",
        },
        {
          id: "threads/list/<m3>",
          kind: "threads",
          text: "Grandchild chair consensus call on framing",
          date: "2026-01-01T12:00:00Z",
        },
        {
          id: "digests/people",
          kind: "digests",
          text: [
            "## Working Group leadership (2)",
            "| Role | Name | Affiliation | Email |",
            "|---|---|---|---|",
            "| Chair | Alice Chair | ExampleCorp (draft) | alice@example.org |",
            "| Area Director | Bob AD | NetCo (draft) | bob@example.org |",
            "",
            "## Document authors / editors (1)",
            "| Name | Documents | Affiliation | Email |",
            "|---|---|---|---|",
            "| Carol Editor | draft-ietf-roles-wg-spec (ed.) | LabCo (draft) | carol@example.org |",
          ].join("\n"),
          date: "2026-01-01",
        },
      ]);
      s.storage.sql.exec(
        "UPDATE documents SET thread='<m1>', author='Carol Editor <carol@example.org>', metadata='{\"messageId\":\"<m1>\"}' WHERE id='threads/list/<m1>'",
      );
      s.storage.sql.exec(
        "UPDATE documents SET thread='<m1>', replyTo='<m1>', author='Dan Reviewer <dan@example.org>', metadata='{\"messageId\":\"<m2>\"}' WHERE id='threads/list/<m2>'",
      );
      s.storage.sql.exec(
        "UPDATE documents SET thread='<m1>', replyTo='<m2>', author='Alice Chair <alice@example.org>', metadata='{\"messageId\":\"<m3>\"}' WHERE id='threads/list/<m3>'",
      );
    });

    const defs = definitions(env);
    // overview surfaces WG leadership directly.
    const ov = (await invoke(defs, "overview", { corpus: "roles-wg" })) as any;
    expect(ov.leadership).toEqual([
      {
        name: "Alice Chair",
        role: "Chair",
        affiliation: "ExampleCorp (draft)",
        email: "alice@example.org",
      },
      {
        name: "Bob AD",
        role: "Area Director",
        affiliation: "NetCo (draft)",
        email: "bob@example.org",
      },
    ]);

    // find_replies walks transitively (child + grandchild) in chronological order and attaches roles.
    const replies = (await invoke(defs, "find_replies", {
      corpus: "roles-wg",
      messageId: "<m1>",
    })) as any;
    expect(replies.mode).toBe("reply_tree");
    expect(replies.threadMessages).toBe(3);
    expect(replies.anchor.roles).toEqual(["Editor", "Author"]);
    expect(replies.items.map((x: any) => x.id)).toEqual(["threads/list/<m2>", "threads/list/<m3>"]);
    expect(replies.items[1].roles).toEqual(["Chair"]);
    expect(replies.items[1].affiliation).toBe("ExampleCorp (draft)");

    // Passing include_thread=true (or thread key) returns the whole thread chronologically.
    const whole = (await invoke(defs, "find_replies", {
      corpus: "roles-wg",
      messageId: "threads/list/<m2>",
      include_thread: true,
    })) as any;
    expect(whole.mode).toBe("whole_thread");
    expect(whole.items).toHaveLength(3);

    // role="Chair" filters search_corpus, read_digest(kind="people"), and find_person.
    const chairSearch = (await invoke(defs, "search_corpus", {
      corpus: "roles-wg",
      query: "framing",
      role: "Chair",
    })) as any;
    expect(chairSearch.items.map((x: any) => x.id)).toEqual(["threads/list/<m3>"]);
    expect(chairSearch.items[0].roles).toEqual(["Chair"]);

    const chairs = (await invoke(defs, "read_digest", {
      corpus: "roles-wg",
      kind: "people",
      role: "Chair",
    })) as any;
    expect(chairs.items).toHaveLength(1);
    expect(chairs.items[0]).toMatchObject({ title: "Alice Chair", roles: ["Chair"] });

    const editors = (await invoke(defs, "find_person", {
      corpus: "roles-wg",
      role: "Editor",
    })) as any;
    expect(editors.items[0]).toMatchObject({ title: "Carol Editor", roles: ["Editor", "Author"] });

    // tally_positions surfaces chairStatements at the top.
    const tally = (await invoke(defs, "tally_positions", {
      corpus: "roles-wg",
      thread: "<m1>",
    })) as any;
    expect(tally.chairStatements).toHaveLength(1);
    expect(tally.chairStatements[0].id).toBe("threads/list/<m3>");
  });

  it("handles 70-char messageIds without SQLite LIKE limit, prefers WG repo in get_issue, keeps gather_status read-only, sweeps partial Vectorize batches, isolates which_corpus cache, and propagates summarize partial", async () => {
    // 1. Long >50-byte messageId with '_' works in find_replies and grep_corpus without SQLite LIKE error.
    const longId = "<CADNypP_iOUp6K90V4a=WcDOhqpG5yUv+VXh_jOwtLhEJf7s4jA@mail.gmail.com>";
    const childId = "<CHILD_99999999999999999999999999999999999999999999@mail.gmail.com>";
    const hardStub = env.CORPUS.get(env.CORPUS.idFromName("hard-wg"));
    await runInDurableObject(hardStub, async (_i, s) => {
      await seedPublished(s, "hard-wg", "v1", [
        {
          id: `threads/hard-wg/${longId}`,
          kind: "threads",
          text: `Root mentioning ${longId}`,
          date: "2026-01-01T10:00:00Z",
        },
        {
          id: `threads/hard-wg/${childId}`,
          kind: "threads",
          text: "Reply to 70-char Gmail ID",
          date: "2026-01-01T11:00:00Z",
        },
        {
          id: "issues/hard-wg/spec/163",
          kind: "issues",
          text: "Primary WG issue 163",
          date: "2026-01-02",
        },
        {
          id: "issues/other-org/spec/163",
          kind: "issues",
          text: "Other repo issue 163",
          date: "2026-01-02",
        },
      ]);
      s.storage.sql.exec("UPDATE documents SET thread=? WHERE id LIKE 'threads/hard-wg/%'", longId);
      s.storage.sql.exec(
        "UPDATE documents SET replyTo=? WHERE id=?",
        longId,
        `threads/hard-wg/${childId}`,
      );
    });
    const defs = definitions(env);
    const longReplies = (await invoke(defs, "find_replies", {
      corpus: "hard-wg",
      messageId: longId,
    })) as any;
    expect(longReplies.mode).toBe("reply_tree");
    expect(longReplies.items.map((x: any) => x.id)).toEqual([`threads/hard-wg/${childId}`]);

    const longGrep = (await invoke(defs, "grep_corpus", {
      corpus: "hard-wg",
      pattern: longId,
    })) as any;
    expect(longGrep.matches).toBe(1);

    // 2. get_issue with bare #163 prefers the WG's own repo when unique.
    const issue163 = (await invoke(defs, "get_issue", { corpus: "hard-wg", id: "163" })) as any;
    expect(issue163.id).toBe("issues/hard-wg/spec/163");

    // 3. gather_status is strictly read-only even when updated > 60s ago and getAlarm() === null.
    await runInDurableObject(hardStub, async (_i, s) => {
      await s.storage.put("job", {
        id: "in-flight-job",
        state: "running",
        started: "2026-01-01T00:00:00.000Z",
        updated: "2026-01-01T00:00:00.000Z",
        completed: 5,
        config: { name: "hard-wg", group: "hard-wg" },
      });
      s.storage.sql.exec(
        'INSERT OR REPLACE INTO tasks (job,task,done) VALUES (\'in-flight-job\',\'{"type":"group","url":"https://datatracker.ietf.org"}\',0)',
      );
    });
    const st = (await invoke(defs, "gather_status", { corpus: "hard-wg" })) as any;
    expect(st.job.state).toBe("running");
    expect(st.pending).toBe(1);

    // 4. Mid-batch Vectorize failure still leaves a pending vectors row so cleanup sweeps batch 1 cleanly.
    const vecStub = env.CORPUS.get(env.CORPUS.idFromName("partial-vec-wg"));
    const hugeBody = Array.from(
      { length: 40 },
      (_, i) => `${i + 1}. Heading ${i}\n${"word ".repeat(300)}`,
    ).join("\n");
    await runInDurableObject(vecStub, async (_i, s) => {
      await seedPublished(s, "partial-vec-wg", "v-big", [
        { id: "drafts/draft-big-00", kind: "drafts", text: hugeBody, date: "2026-01-01" },
      ]);
      await s.storage.put("job", {
        id: "v-big",
        state: "done",
        started: "2026-01-01T00:00:00.000Z",
        finished: "2026-01-01T00:01:00.000Z",
        completed: 1,
        config: { name: "partial-vec-wg", group: "partial-vec-wg" },
      });
    });
    let upsertCalls = 0;
    const upsertedIds: string[] = [];
    const deletedIds: string[] = [];
    const flakyVectors = {
      upsert: async (rows: { id: string; namespace?: string }[]) => {
        upsertCalls++;
        if (upsertCalls === 2) throw new Error("Simulated batch 2 failure");
        upsertedIds.push(...rows.filter((r) => r.namespace !== "_router").map((r) => r.id));
        return { count: rows.length };
      },
      deleteByIds: async (ids: string[]) => {
        deletedIds.push(...ids);
        return { count: ids.length };
      },
    } as unknown as VectorizeIndex;
    const vecAi = {
      run: async (_m: string, a: { text: string[] }) => ({ data: a.text.map(fakeVec) }),
    } as unknown as Ai;
    const vecUpstream = {
      idFromName: (n: string) => env.UPSTREAM.idFromName(n),
      get: () => ({ embeddings: async (texts: string[]) => texts.map(fakeVec) }),
    } as unknown as DurableObjectNamespace;
    await runInDurableObject(vecStub, async (_inst, s) => {
      const c = new Corpus(s, {
        ...env,
        AI: vecAi,
        UPSTREAM: vecUpstream,
        VECTORS: flakyVectors,
        EMBEDDINGS: "on",
      });
      await c.alarm();
      // Poison-pill batch failure is isolated (complete=-1) while preserving chunks so cleanup sweeps cleanly.
      const row = s.storage.sql
        .exec<{ chunks: number; complete: number }>("SELECT chunks, complete FROM vectors")
        .toArray()[0];
      expect(row.complete).toBe(-1);
      expect(row.chunks).toBeGreaterThan(32);
      expect(c.overview().indexing.indexed).toBe(0);
      // Replace published version; cleanup sweep must delete ALL upserted batch-1 IDs (zero orphans).
      await seedPublished(s, "partial-vec-wg", "v-new", [
        { id: "drafts/draft-small-00", kind: "drafts", text: "Small", date: "2026-01-02" },
      ]);
      const c2 = new Corpus(s, {
        ...env,
        AI: vecAi,
        VECTORS: flakyVectors,
        EMBEDDINGS: "off",
      });
      await c2.alarm();
      expect(upsertedIds.every((id) => deletedIds.includes(id))).toBe(true);
      expect(s.storage.sql.exec("SELECT * FROM vectors").toArray()).toHaveLength(0);
    });

    // 5. which_corpus marks partial on per-corpus errors, skips caching, and never leaks operator diagnostics to public callers.
    const reg = corpusClient(env, "_registry");
    await reg.register({ name: "hard-wg", group: "hard-wg" });
    await reg.register({ name: "err-diag-wg", group: "err-diag-wg" });
    const diagEnv: Env = {
      ...env,
      CORPUS: {
        idFromName: (n: string) => env.CORPUS.idFromName(n),
        get: (id: DurableObjectId) => {
          const real = env.CORPUS.get(id);
          if (id.toString() === env.CORPUS.idFromName("err-diag-wg").toString()) {
            return {
              search: async () => {
                throw new Error("SQLITE_BUSY: internal lock detail");
              },
            } as unknown as DurableObjectStub;
          }
          return real;
        },
      } as unknown as DurableObjectNamespace,
    };
    const opRes = (await invoke(definitions(diagEnv, true), "which_corpus", {
      query: "Reply",
    })) as any;
    expect(opRes.partial).toBe(true);
    expect(opRes.failed).toBeGreaterThanOrEqual(1);
    expect(opRes.results.find((r: any) => r.corpus === "err-diag-wg")?.error).toContain(
      "SQLITE_BUSY",
    );
    const pubRes = (await invoke(definitions(diagEnv, false), "which_corpus", {
      query: "Reply",
    })) as any;
    expect(pubRes.partial).toBe(true);
    expect(pubRes.failed).toBeGreaterThanOrEqual(1);
    expect(pubRes.results.find((r: any) => r.corpus === "err-diag-wg")?.error).toBe(
      "Operation failed",
    );

    // 6. summarize uses paged SQL projection and propagates per-record truncation into partial on fresh & cached runs.
    const sumStub = env.CORPUS.get(env.CORPUS.idFromName("sum-partial-wg"));
    await runInDurableObject(sumStub, async (_i, s) => {
      await seedPublished(s, "sum-partial-wg", "v1", [
        {
          id: "threads/sum/1",
          kind: "threads",
          text: "A".repeat(4500),
          date: "2026-01-01T00:00:00Z",
        },
        {
          id: "threads/sum/2",
          kind: "threads",
          text: "Short reply",
          date: "2026-01-01T01:00:00Z",
        },
      ]);
      s.storage.sql.exec("UPDATE documents SET thread='t-sum' WHERE kind='threads'");
    });
    const sumAi = {
      run: async () => ({ response: "Concise summary [1] [2]" }),
    } as unknown as Ai;
    const sumDefs = definitions({ ...env, AI: sumAi });
    const fresh = (await invoke(sumDefs, "summarize", {
      corpus: "sum-partial-wg",
      id: "threads/sum/1",
    })) as any;
    expect(fresh.cached).toBe(false);
    expect(fresh.partial).toBe(true);
    const cached = (await invoke(sumDefs, "summarize", {
      corpus: "sum-partial-wg",
      id: "threads/sum/1",
    })) as any;
    expect(cached.cached).toBe(true);
    expect(cached.partial).toBe(true);
  });

  it("supports RFC 9457 errors, execute search, hybrid RRF + role pre-filtering, embedding timeout, thread grouping, chronological firstId, bot sorting, get_issue number/repo, and optional probe 404s", async () => {
    // 1. RFC 9457 application/problem+json on HTTP 404/401/413.
    const notFound = await worker.fetch(new Request("https://test/missing"), env);
    expect(notFound.status).toBe(404);
    expect(notFound.headers.get("content-type")).toBe("application/problem+json");
    expect(await notFound.json()).toMatchObject({
      type: "about:blank",
      title: "Not Found",
      status: 404,
      instance: "/missing",
    });
    const unauth = await adminWorker.fetch(
      new Request("https://test/admin/stop", { method: "POST", body: "{}" }),
      env,
    );
    expect(unauth.status).toBe(401);
    expect(unauth.headers.get("content-type")).toBe("application/problem+json");
    expect(await unauth.json()).toMatchObject({ status: 401, instance: "/admin/stop" });
    const tooLarge = await worker.fetch(
      new Request("https://test/mcp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: "x".repeat(65_000),
      }),
      env,
    );
    expect(tooLarge.status).toBe(413);
    expect(tooLarge.headers.get("content-type")).toBe("application/problem+json");
    expect(await tooLarge.json()).toMatchObject({ status: 413, maxBytes: 64000 });

    // 2. execute supports ietf.call("search", ...).
    const execRes = await rpc("tools/call", {
      name: "execute",
      arguments: {
        code: `async () => { const found = await ietf.call("search", { query: "draft" }); return found.map(x => x.name); }`,
      },
    });
    expect(execRes.body.result.isError).toBeFalsy();
    const names = JSON.parse(execRes.body.result.content[0].text) as string[];
    expect(names).toContain("get_draft");

    // 3. Seed corpus for threads firstId, people bot sorting, get_issue number+repo, and hybrid RRF search.
    const stub = env.CORPUS.get(env.CORPUS.idFromName("ux-wg"));
    const docs = [
      {
        id: "threads/ux/<zzz-first@example.org>",
        kind: "threads",
        title: "Web Bot Auth framing",
        text: "Original proposal on Signature-Agent and framing.",
        date: "2026-01-01T10:00:00Z",
        author: "Alice <alice@example.org>",
        thread: "<zzz-first@example.org>",
        url: "https://mailarchive.ietf.org/arch/msg/ux/first",
      },
      {
        id: "threads/ux/<aaa-reply@example.org>",
        kind: "threads",
        title: "Re: Web Bot Auth framing",
        text: "Chair follow-up on Signature-Agent framing.",
        date: "2026-01-02T10:00:00Z",
        author: "David Schinazi <dschinazi@example.org>",
        thread: "<zzz-first@example.org>",
        url: "https://mailarchive.ietf.org/arch/msg/ux/second",
      },
      {
        id: "issues/ux-wg/spec/14",
        kind: "issues",
        title: "Signature-Agent header: URI vs JWKS discovery",
        text: "Should Signature-Agent carry a URI pointing to a JWKS directory or inline keys?",
        date: "2026-01-03T10:00:00Z",
        author: "DavidSchinazi",
        thread: "",
        url: "https://github.com/ux-wg/spec/issues/14",
      },
      {
        id: "issues/ux-wg/spec/14/comments/1",
        kind: "issues",
        title: "Comment on issues/ux-wg/spec/14",
        text: "Chair note: URI pointing to JWKS keeps Signature-Agent compact.",
        date: "2026-01-04T10:00:00Z",
        author: "DavidSchinazi",
        thread: "issues/ux-wg/spec/14",
        url: "https://github.com/ux-wg/spec/issues/14#issuecomment-1",
      },
      {
        id: "issues/other-org/alt/14",
        kind: "issues",
        title: "Other repo issue 14",
        text: "Alternate repo issue.",
        date: "2026-01-04T12:00:00Z",
        author: "bob",
        thread: "",
        url: "https://github.com/other-org/alt/issues/14",
      },
      {
        id: "issues/ux-wg/spec/99",
        kind: "issues",
        title: "Unrelated noise",
        text: "Signature-Agent unrelated chatter by non-chair.",
        date: "2026-01-05T10:00:00Z",
        author: "carol",
        thread: "",
        url: "https://github.com/ux-wg/spec/issues/99",
      },
    ];
    let h99 = "";
    await runInDurableObject(stub, async (_i, s) => {
      await seedPublished(s, "ux-wg", "v1", docs);
      for (const d of docs) {
        const prev = s.storage.sql
          .exec<{ rowid: number; title: string; text: string }>(
            "SELECT rowid, title, text FROM documents WHERE version='v1' AND id=?",
            d.id,
          )
          .one();
        s.storage.sql.exec(
          "INSERT INTO search_fts(search_fts, rowid, title, text) VALUES('delete', ?, ?, ?)",
          prev.rowid,
          prev.title,
          prev.text,
        );
        s.storage.sql.exec(
          "UPDATE documents SET title=?, author=?, thread=?, url=? WHERE version='v1' AND id=?",
          d.title,
          d.author,
          d.thread,
          d.url,
          d.id,
        );
        s.storage.sql.exec(
          "INSERT INTO search_fts(rowid, title, text) VALUES (?,?,?)",
          prev.rowid,
          d.title,
          d.text,
        );
      }
      // Insert consolidated people including bot + Chair with linked GitHub login DavidSchinazi.
      const people = [
        {
          id: "people/00001",
          title: "internet-drafts@ietf.org",
          meta: {
            personId: "00001",
            emails: ["internet-drafts@ietf.org"],
            aliases: ["internet-drafts@ietf.org"],
            github: [],
            records: 500,
            roles: [],
          },
        },
        {
          id: "people/119562",
          title: "David Schinazi",
          meta: {
            personId: "119562",
            emails: ["dschinazi@example.org"],
            aliases: ["David Schinazi <dschinazi@example.org>", "DavidSchinazi"],
            github: ["DavidSchinazi"],
            records: 12,
            roles: ["Chair"],
          },
        },
        {
          id: "people/22222",
          title: "Alice",
          meta: {
            personId: "22222",
            emails: ["alice@example.org"],
            aliases: ["Alice <alice@example.org>"],
            github: [],
            records: 25,
            roles: [],
          },
        },
      ];
      for (const p of people) {
        const ph = await sha256(new TextEncoder().encode(p.title));
        s.storage.sql.exec(
          "INSERT INTO documents VALUES ('v1',?,'people',?,'','', '', '', '', '', '', ?, ?, ?)",
          p.id,
          p.title,
          JSON.stringify(p.meta.roles),
          JSON.stringify(p.meta),
          ph,
        );
      }
      const h99Row = s.storage.sql
        .exec<{ hash: string }>(
          "SELECT hash FROM documents WHERE version='v1' AND id=?",
          "issues/ux-wg/spec/99",
        )
        .one();
      h99 = h99Row.hash;
      // Add a Datatracker draft-authors record so Alice gets Author role + affiliation on find_replies/search.
      const daMeta = JSON.stringify({
        person: "/api/v1/person/person/22222/",
        email: "/api/v1/person/email/alice@example.org/",
        affiliation: "ExampleLabs",
      });
      s.storage.sql.exec(
        "INSERT INTO documents VALUES ('v1','draft-authors/1','draft-authors','Alice',?, '', '', '', '', '', '', '[]', ?, 'da1')",
        daMeta,
        daMeta,
      );
      s.storage.sql.exec(
        "INSERT INTO vectors (id, hash, chunks, corpus, complete) VALUES (?,?,?,?,1)",
        "issues/ux-wg/spec/99",
        h99,
        1,
        "ux-wg",
      );
    });

    const defs = definitions(env);
    // 4. Thread list picks chronologically earliest message (not lexicographic min(id)).
    const threads = (await invoke(defs, "read_digest", {
      corpus: "ux-wg",
      kind: "threads",
    })) as any;
    expect(threads.items[0]).toMatchObject({
      firstId: "threads/ux/<zzz-first@example.org>",
      subject: "Web Bot Auth framing",
      url: "https://mailarchive.ietf.org/arch/msg/ux/first",
      messages: 2,
    });

    // 5. People list sorts real humans before internet-drafts@ietf.org bot.
    const peopleRes = (await invoke(defs, "read_digest", {
      corpus: "ux-wg",
      kind: "people",
    })) as any;
    expect(peopleRes.items.map((p: any) => p.title)).toEqual([
      "Alice",
      "David Schinazi",
      "internet-drafts@ietf.org",
    ]);

    // 6. get_issue accepts bare number (int or string) and optional repo.
    const byNum = (await invoke(defs, "get_issue", { corpus: "ux-wg", number: 14 })) as any;
    expect(byNum.id).toBe("issues/ux-wg/spec/14");
    const byRepo = (await invoke(defs, "get_issue", {
      corpus: "ux-wg",
      number: "14",
      repo: "other-org/alt",
    })) as any;
    expect(byRepo.id).toBe("issues/other-org/alt/14");

    // 7. Hybrid RRF: Vectorize returns ONLY non-chair issue #99, yet role="Chair" returns Chair's
    // mail + GitHub hits via pre-filtered FTS5 fusion, grouped 1-per-thread with threadHits + consensus warning.
    const vec = mockVectorize();
    await vec.index.upsert([
      {
        id: "9".repeat(64),
        namespace: "ux-wg",
        values: fakeVec("Signature-Agent"),
        metadata: {
          document: "issues/ux-wg/spec/99",
          hash: h99,
          kind: "issues",
          date: 20260105,
          startLine: 1,
          endLine: 1,
        },
      },
    ]);
    const ai = {
      run: async (_m: string, a: { text: string[] }) => ({ data: a.text.map(fakeVec) }),
    } as unknown as Ai;
    const semDefs = definitions({ ...env, AI: ai, VECTORS: vec.index, EMBEDDINGS: "on" });
    const chairHits = (await invoke(semDefs, "search_corpus", {
      corpus: "ux-wg",
      query: "Signature-Agent",
      role: "Chair",
    })) as any;
    expect(chairHits.mode).toBe("semantic");
    expect(chairHits.items.map((x: any) => x.id).sort()).toEqual([
      "issues/ux-wg/spec/14",
      "threads/ux/<aaa-reply@example.org>",
    ]);
    // Issue #14 and its comment by Chair collapse into 1 row with threadHits: 2 and Chair role tag.
    const issue14 = chairHits.items.find((x: any) => x.id === "issues/ux-wg/spec/14");
    expect(issue14.roles).toContain("Chair");
    expect(issue14.threadHits).toBe(2);
    expect(chairHits.warning).toMatch(/consensus/i);

    // 8. Hyphenated & plain-language queries ("Signature-Agent URI-vs-JWKS" and "should Signature-Agent be a URI or JWKS") rank issue #14 #1 via stop-word stripping + term coverage + RRF.
    const plainHits = (await invoke(semDefs, "search_corpus", {
      corpus: "ux-wg",
      query: "Signature-Agent URI-vs-JWKS",
    })) as any;
    expect(plainHits.items[0].id).toBe("issues/ux-wg/spec/14");
    const nlHits = (await invoke(semDefs, "search_corpus", {
      corpus: "ux-wg",
      query: "should Signature-Agent be a URI or JWKS",
    })) as any;
    expect(nlHits.items[0].id).toBe("issues/ux-wg/spec/14");

    // 8b. Cold-gathered draft-authors enrich Author role & affiliation on find_replies and search_corpus(role="Author").
    const uxReplies = (await invoke(defs, "find_replies", {
      corpus: "ux-wg",
      messageId: "<zzz-first@example.org>",
      include_thread: true,
    })) as any;
    expect(uxReplies.anchor.roles).toContain("Author");
    expect(uxReplies.anchor.affiliation).toBe("ExampleLabs");
    expect(uxReplies.items.find((x: any) => x.id.includes("aaa-reply"))?.roles).toContain("Chair");

    // 9. Embedding timeout falls back cleanly to lexical with reason="embedding_timeout".
    const { EmbedTimeoutError } = await import("../src/embeddings");
    const slowAi = {
      run: async () => {
        throw new EmbedTimeoutError(2500);
      },
    } as unknown as Ai;
    const timeoutDefs = definitions({ ...env, AI: slowAi, VECTORS: vec.index, EMBEDDINGS: "on" });
    const timedOut = (await invoke(timeoutDefs, "search_corpus", {
      corpus: "ux-wg",
      query: "unique-timeout-query-jwks",
    })) as any;
    expect(timedOut).toMatchObject({ mode: "lexical_fallback", reason: "embedding_timeout" });
    expect(timedOut.items.length).toBeGreaterThan(0);

    // 10. Optional probe 404 does not pollute job.skipped.
    const probeStub = env.CORPUS.get(env.CORPUS.idFromName("opt-probe-wg"));
    fetchMock
      .get("https://ietfminutes.org")
      .intercept({ path: "/minutes/ietf125/opt-probe-wg.txt" })
      .reply(404, "Not found");
    await runInDurableObject(probeStub, async (_i, s) => {
      const c = new Corpus(s, env);
      await s.storage.put("job", {
        id: "j-opt",
        config: { name: "opt-probe-wg" },
        state: "running",
        started: "2026-01-01T00:00:00Z",
        updated: "2026-01-01T00:00:00Z",
        completed: 0,
      });
      const docRow = s.storage.sql
        .exec<{ rowid: number }>(
          "INSERT INTO documents VALUES ('j-opt','drafts/d-00','drafts','D','Draft text','https://example.org/d','2026-01-01','','','','','[]','{}','h1') RETURNING rowid",
        )
        .one();
      s.storage.sql.exec(
        "INSERT INTO search_fts(rowid, title, text) VALUES (?,'D','Draft text')",
        docRow.rowid,
      );
      s.storage.sql.exec(
        "INSERT INTO tasks(job,task) VALUES ('j-opt',?)",
        JSON.stringify({
          type: "text",
          url: "https://ietfminutes.org/minutes/ietf125/opt-probe-wg.txt",
          data: {
            optional: true,
            id: "meetings/125/auto",
            kind: "auto-minutes",
            title: "Auto",
            url: "https://ietfminutes.org/minutes/ietf125/opt-probe-wg.txt",
          },
        }),
      );
      await c.alarm();
      const st = await c.status();
      expect(st.job?.state).toBe("done");
      expect(st.job?.skipped ?? []).toEqual([]);
    });

    // 11. Dedicated ietf-mcp-admin Worker relies purely on ctx.access.getIdentity() and proxies Corpus DO ops.
    const adminEnv: Env = {
      ...env,
      CF_ACCESS_AUD: "aud-tag-123",
      OPERATOR_EMAIL: "op@example.com",
    };
    const noCtx = await adminWorker.fetch(
      new Request("https://test/admin", { headers: { "Cf-Access-Jwt-Assertion": "a.b.c" } }),
      adminEnv,
    );
    expect(noCtx.status).toBe(401);
    const badOrigin = await adminWorker.fetch(
      new Request("https://test/admin/stop", {
        method: "POST",
        headers: { origin: "https://evil.example", "content-type": "application/json" },
        body: JSON.stringify({ corpus: "ux-wg" }),
      }),
      adminEnv,
    );
    expect(badOrigin.status).toBe(403);
    const okCtx = {
      access: { aud: "aud-tag-123", getIdentity: async () => ({ email: "op@example.com" }) },
    } as unknown as ExecutionContext;
    const adminHtml = await adminWorker.fetch(new Request("https://test/admin"), adminEnv, okCtx);
    expect(adminHtml.status).toBe(200);
    expect(adminHtml.headers.get("content-type")).toContain("text/html");
    const adminJson = await adminWorker.fetch(
      new Request("https://test/admin/analytics"),
      adminEnv,
      okCtx,
    );
    expect(adminJson.status).toBe(200);
    expect((await adminJson.json()) as any).toHaveProperty("totals");
    const stopRes = await adminWorker.fetch(
      new Request("https://test/admin/stop", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ corpus: "ux-wg" }),
      }),
      adminEnv,
      okCtx,
    );
    expect(stopRes.status).toBe(200);
    const idxRes = await adminWorker.fetch(
      new Request("https://test/admin/index", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ corpus: "ux-wg" }),
      }),
      adminEnv,
      okCtx,
    );
    expect(idxRes.status).toBe(200);
    expect(await idxRes.json()).toMatchObject({ corpus: "ux-wg" });

    // Form POST requires same-origin Origin or Sec-Fetch-Site and supports gather/progress/stop flow.
    const noOriginForm = await adminWorker.fetch(
      new Request("https://test/admin/gather", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: "corpus=ux-wg",
      }),
      adminEnv,
      okCtx,
    );
    expect(noOriginForm.status).toBe(403);

    await corpusClient(env, "_registry").register({ name: "ux-wg", group: "ux-wg" });
    const uxStub = env.CORPUS.get(env.CORPUS.idFromName("ux-wg"));
    await runInDurableObject(uxStub, async (_i, s) => {
      await s.storage.put("job", {
        id: "live-job",
        config: { name: "ux-wg", group: "ux-wg" },
        state: "running",
        started: new Date().toISOString(),
        completed: 12,
        phase: "topics",
      });
      s.storage.sql.exec("INSERT INTO tasks (job, task, done) VALUES ('live-job', '{}', 0)");
    });
    const runningHtml = await (
      await adminWorker.fetch(new Request("https://test/admin?msg=Started"), adminEnv, okCtx)
    ).text();
    expect(runningHtml).toContain('<meta http-equiv="refresh" content="5">');
    expect(runningHtml).toContain("running 12/13 · topics");
    expect(runningHtml).toContain('action="/admin/stop"');
    expect(runningHtml).toContain("Started");

    const stopForm = await adminWorker.fetch(
      new Request("https://test/admin/stop", {
        method: "POST",
        headers: {
          origin: "https://test",
          "content-type": "application/x-www-form-urlencoded",
        },
        body: "corpus=ux-wg&days=30",
      }),
      adminEnv,
      okCtx,
    );
    expect(stopForm.status).toBe(303);
    expect(stopForm.headers.get("location")).toBe("/admin?days=30&msg=Stopped%20ux-wg.");

    const gatherForm = await adminWorker.fetch(
      new Request("https://test/admin/gather", {
        method: "POST",
        headers: {
          origin: "https://test",
          "content-type": "application/x-www-form-urlencoded",
        },
        body: "corpus=new-form-wg&days=7",
      }),
      adminEnv,
      okCtx,
    );
    expect(gatherForm.status).toBe(303);
    expect(gatherForm.headers.get("location")).toContain("new-form-wg");
    await corpusClient(env, "new-form-wg").stop();
  });

  it("supports external-content FTS5 batched purge, legacy search migration, and hourly delta refreshes", async () => {
    // 1. Legacy DO with old `search` FTS5 table serves reads before publish, then migrates to `search_fts` on full publish.
    const legStub = env.CORPUS.get(env.CORPUS.idFromName("legacy-fts-wg"));
    await runInDurableObject(legStub, async (_i, s) => {
      s.storage.sql.exec(
        "CREATE VIRTUAL TABLE IF NOT EXISTS search USING fts5(version UNINDEXED,id UNINDEXED,title,text)",
      );
      s.storage.sql.exec("DELETE FROM publication");
      s.storage.sql.exec("INSERT INTO publication VALUES ('v-old','2026-01-01T00:00:00Z')");
      s.storage.sql.exec(
        "INSERT INTO documents VALUES ('v-old','rfcs/rfc9110','rfcs','Legacy Title','Legacy uniqueword body','https://example.org/old','2026-01-01','','','','','[]','{}','h0')",
      );
      s.storage.sql.exec(
        "INSERT INTO search VALUES ('v-old','rfcs/rfc9110','Legacy Title','Legacy uniqueword body')",
      );
      const leg = new Corpus(s, env);
      expect(leg.search("uniqueword").items.map((x) => x.id)).toEqual(["rfcs/rfc9110"]);
    });
    fetchMock
      .get("https://www.rfc-editor.org")
      .intercept({ path: "/rfc/rfc9111.json" })
      .reply(200, JSON.stringify({ title: "HTTP Caching", current_status: "INTERNET STANDARD" }), {
        headers: { "content-type": "application/json" },
      });
    fetchMock
      .get("https://www.rfc-editor.org")
      .intercept({ path: "/rfc/rfc9111.txt" })
      .reply(200, "Modern freshword caching rules.", { headers: { "content-type": "text/plain" } });
    const legClient = corpusClient(env, "legacy-fts-wg");
    await legClient.start({ name: "legacy-fts-wg", rfcs: [9111] });
    for (let i = 0; i < 6; i++) await runDurableObjectAlarm(legStub);
    expect((await legClient.search("freshword")).items.map((x) => x.id)).toEqual(["rfcs/rfc9111"]);
    expect((await legClient.search("uniqueword")).items).toEqual([]);
    await runInDurableObject(legStub, async (_i, s) => {
      // Legacy `search` table dropped and old `v-old` document purged cleanly without FTS corruption.
      const legacyTable = s.storage.sql
        .exec("SELECT 1 FROM sqlite_master WHERE type='table' AND name='search'")
        .toArray();
      expect(legacyTable).toHaveLength(0);
      const totalDocs = s.storage.sql
        .exec<{ n: number }>("SELECT count(*) n FROM documents")
        .one().n;
      expect(totalDocs).toBe(1);
    });

    // 2. Hourly delta refresh upserts into active snapshot without changing version or spending new-corpus budget.
    const deltaStub = env.CORPUS.get(env.CORPUS.idFromName("delta-wg"));
    fetchMock
      .get("https://api.github.com")
      .intercept({ path: "/repos/org/spec/issues?page=1&per_page=100&state=all" })
      .reply(
        200,
        JSON.stringify([
          {
            number: 1,
            title: "Initial issue",
            body: "First body",
            html_url: "https://github.com/org/spec/issues/1",
            created_at: "2026-06-01T00:00:00Z",
            state: "open",
            user: { login: "alice" },
            labels: [],
          },
        ]),
        { headers: { "content-type": "application/json" } },
      );
    fetchMock
      .get("https://datatracker.ietf.org")
      .intercept({ path: "/api/v1/person/personextresource/?limit=100&name=github_username" })
      .reply(200, JSON.stringify({ objects: [] }), {
        headers: { "content-type": "application/json" },
      });
    const deltaClient = corpusClient(env, "delta-wg");
    await deltaClient.start({ name: "delta-wg", repos: ["org/spec"] });
    for (let i = 0; i < 6; i++) await runDurableObjectAlarm(deltaStub);
    const v1 = (await deltaClient.overview()).version;
    expect(v1).toBeTruthy();

    // Within 1h cooldown, public refresh reuses without calling upstream.
    expect(
      await deltaClient.start({ name: "delta-wg", repos: ["org/spec"] }, { publicBudget: 1 }),
    ).toMatchObject({ reused: true });

    // Backdate finished timestamp > 1h so public refresh runs as delta (and doesn't touch DAILY_GATHERS=0!).
    const pastIso = new Date(Date.now() - 2 * 3600_000).toISOString();
    await runInDurableObject(deltaStub, async (_i, s) => {
      const job = (await s.storage.get<Record<string, unknown>>("job"))!;
      await s.storage.put("job", { ...job, finished: pastIso });
    });
    const expectedSince = new Date(Date.parse(pastIso) - 300_000).toISOString();
    fetchMock
      .get("https://api.github.com")
      .intercept({
        path: `/repos/org/spec/issues?page=1&per_page=100&since=${encodeURIComponent(expectedSince)}&state=all`,
      })
      .reply(
        200,
        JSON.stringify([
          {
            number: 2,
            title: "Second delta issue",
            body: "Delta unique token deltaupserted",
            html_url: "https://github.com/org/spec/issues/2",
            created_at: "2026-06-02T00:00:00Z",
            state: "open",
            user: { login: "bob" },
            labels: [],
          },
        ]),
        { headers: { "content-type": "application/json" } },
      );
    const deltaJob = (await deltaClient.start(
      { name: "delta-wg", repos: ["org/spec"] },
      { publicBudget: 0 },
    )) as any;
    expect(deltaJob.delta).toBe(true);
    for (let i = 0; i < 4; i++) await runDurableObjectAlarm(deltaStub);
    expect((await deltaClient.overview()).version).toBe(v1);
    expect((await deltaClient.search("deltaupserted")).items.map((x) => x.id)).toEqual([
      "issues/org/spec/2",
    ]);
    expect((await deltaClient.count({ kind: "issues" })).count).toBe(2);

    // Full rebuild on an existing corpus (>7d since last full publish) still requires DAILY_GATHERS.
    await corpusClient(env, "_registry").register({ name: "delta-wg", repos: ["org/spec"] });
    await runInDurableObject(deltaStub, async (_i, s) => {
      const job = (await s.storage.get<Record<string, unknown>>("job"))!;
      await s.storage.put("job", { ...job, finished: pastIso });
      await s.storage.put("last_full_publish", Date.now() - 8 * 86400_000);
    });
    await expect(
      invoke(definitions({ ...env, DAILY_GATHERS: "0" }), "start_gather", { name: "delta-wg" }),
    ).rejects.toThrow(/Daily shared gather budget reached/);

    // read_file_section rejects GLOB wildcard characters in repo filter.
    await expect(
      invoke(definitions(env), "read_file_section", { corpus: "delta-wg", id: "#1", repo: "*/*" }),
    ).rejects.toThrow(/Invalid repository filter/);

    // Field-level ZodError formatting names the invalid parameter instead of dumping raw JSON.
    const badArg = await rpc("tools/call", {
      name: "execute",
      arguments: {
        code: `async () => ietf.call("search_corpus", { corpus: "BAD CORPUS!", query: "test" })`,
      },
    });
    expect(badArg.body.result.isError).toBe(true);
    expect(JSON.parse(badArg.body.result.content[0].text).error).toMatch(/^corpus:/);

    // Cross-corpus search_corpus({ corpora }) returns one merged ranking with corpus tags.
    const merged = (await invoke(definitions(env), "search_corpus", {
      corpora: ["delta-wg", "legacy-fts-wg"],
      query: "deltaupserted freshword",
      limit: 5,
    })) as any;
    expect(merged.items.map((x: any) => x.corpus).sort()).toEqual(["delta-wg", "legacy-fts-wg"]);

    // Semantic which_corpus routes via `_router` namespace in 1 Vectorize query.
    const routerVec = mockVectorize();
    const routerAi = {
      run: async (_m: string, a: { text: string[] }) => ({ data: a.text.map(fakeVec) }),
    } as unknown as Ai;
    await corpusClient(env, "_registry").register({ name: "legacy-fts-wg", rfcs: [9111] });
    await routerVec.index.upsert([
      {
        id: "r".repeat(64),
        namespace: "_router",
        values: fakeVec("HTTP caching"),
        metadata: { corpus: "legacy-fts-wg", kind: "drafts", label: "HTTP caching rules" },
      },
    ]);
    const routed = (await invoke(
      definitions({ ...env, AI: routerAi, VECTORS: routerVec.index, EMBEDDINGS: "on" }),
      "which_corpus",
      { query: "HTTP caching" },
    )) as any;
    expect(routed.mode).toBe("semantic");
    expect(routed.results[0].corpus).toBe("legacy-fts-wg");
    expect(routerVec.queryCalls).toHaveLength(1);
    expect(routerVec.queryCalls[0].namespace).toBe("_router");

    // scheduled() defaults missing refreshHours to 6h: refreshes stale corpus, skips fresh one.
    await corpusClient(env, "_registry").register({ name: "stale-6h", rfcs: [9110] });
    await corpusClient(env, "_registry").register({ name: "fresh-6h", rfcs: [9110] });
    const oldIso = new Date(Date.now() - 7 * 3600_000).toISOString();
    const freshIso = new Date(Date.now() - 3600_000).toISOString();
    await runInDurableObject(env.CORPUS.get(env.CORPUS.idFromName("stale-6h")), async (_i, s) => {
      await s.storage.put("job", {
        id: "old-j",
        config: { name: "stale-6h", rfcs: [9110] },
        state: "done",
        started: oldIso,
        finished: oldIso,
        completed: 1,
      });
    });
    await runInDurableObject(env.CORPUS.get(env.CORPUS.idFromName("fresh-6h")), async (_i, s) => {
      await s.storage.put("job", {
        id: "fresh-j",
        config: { name: "fresh-6h", rfcs: [9110] },
        state: "done",
        started: freshIso,
        finished: freshIso,
        completed: 1,
      });
    });
    const waits: Promise<unknown>[] = [];
    await worker.scheduled({} as ScheduledController, env, {
      waitUntil: (p: Promise<unknown>) => waits.push(p),
    } as unknown as ExecutionContext);
    await Promise.all(waits);
    expect((await corpusClient(env, "stale-6h").status()).job?.state).toBe("running");
    expect((await corpusClient(env, "fresh-6h").status()).job?.state).toBe("done");
    await corpusClient(env, "stale-6h").stop();

    // Role filtering via metadata.roles, grep_corpus roles + line dedup, GitHub metadata compaction,
    // superseded draft hiding, group_by='file', and structured bounded() truncation.
    const fixStub = env.CORPUS.get(env.CORPUS.idFromName("minor-fixes-wg"));
    await runInDurableObject(fixStub, async (_i, s) => {
      await seedPublished(s, "minor-fixes-wg", "v-fix", [
        {
          id: "issues/org/repo/144/comments/1",
          kind: "issues",
          title: "Comment on #144",
          text: "WBA consensus in the room was boolean",
          url: "https://github.com/org/repo/issues/144#issuecomment-1",
          date: "2026-11-18T00:53:46Z",
          author: "chairhandle",
          thread: "issues/org/repo/144",
          metadata: {
            roles: ["Chair"],
            author_association: "MEMBER",
            user: { login: "chairhandle", avatar_url: "https://avatars/x" },
            reactions: { total_count: 1 },
            body: "WBA consensus in the room was boolean",
          },
        },
        {
          id: "issues/org/repo/144/comments/2",
          kind: "issues",
          title: "Comment on #144",
          text: "Second message about boolean consensus",
          url: "https://github.com/org/repo/issues/144#issuecomment-2",
          date: "2026-11-18T01:00:00Z",
          author: "participant",
          thread: "issues/org/repo/144",
        },
        {
          id: "drafts/draft-test-proto-00",
          kind: "drafts",
          title: "Proto 00",
          text: "uniqueolddrafttoken protocol overview",
          url: "https://datatracker.ietf.org/doc/draft-test-proto/00/",
          date: "2026-01-01",
        },
        {
          id: "drafts/draft-test-proto-01",
          kind: "drafts",
          title: "Proto 01",
          text: "uniqueolddrafttoken updated protocol overview",
          url: "https://datatracker.ietf.org/doc/draft-test-proto/01/",
          date: "2026-06-01",
        },
      ]);
    });
    const d = definitions(env);
    const reGrep = (await invoke(d, "grep_corpus", {
      corpus: "minor-fixes-wg",
      pattern: ".",
      regex: true,
      role: "Chair",
      kind: "issues",
    })) as any;
    expect(reGrep.matches).toBe(1);
    expect(reGrep.items[0].roles).toEqual(["Chair"]);
    expect(reGrep.items[0].author).toBe("chairhandle");
    expect(reGrep.items[0].hits).toHaveLength(1);

    const litGrep = (await invoke(d, "grep_corpus", {
      corpus: "minor-fixes-wg",
      pattern: "consensus",
      role: "Chair",
      kind: "issues",
    })) as any;
    expect(litGrep.matches).toBe(1);
    expect(litGrep.items[0].roles).toEqual(["Chair"]);

    const commentDoc = (await invoke(d, "read_file_section", {
      corpus: "minor-fixes-wg",
      id: "issues/org/repo/144/comments/1",
    })) as any;
    expect(commentDoc.metadata.user).toBeUndefined();
    expect(commentDoc.metadata.reactions).toBeUndefined();
    expect(commentDoc.metadata.body).toBeUndefined();
    expect(commentDoc.metadata.author_association).toBe("MEMBER");

    const latestOnly = (await invoke(d, "search_corpus", {
      corpus: "minor-fixes-wg",
      query: "uniqueolddrafttoken",
      kind: "drafts",
    })) as any;
    expect(latestOnly.items.map((x: any) => x.id)).toEqual(["drafts/draft-test-proto-01"]);

    const withOld = (await invoke(d, "search_corpus", {
      corpus: "minor-fixes-wg",
      query: "uniqueolddrafttoken",
      kind: "drafts",
      group_by: "file",
      include_old_revisions: true,
    })) as any;
    expect(withOld.items.map((x: any) => x.id).sort()).toEqual([
      "drafts/draft-test-proto-00",
      "drafts/draft-test-proto-01",
    ]);

    const byFile = (await invoke(d, "search_corpus", {
      corpus: "minor-fixes-wg",
      query: "boolean consensus",
      kind: "issues",
      group_by: "file",
    })) as any;
    expect(byFile.items).toHaveLength(2);

    const digestLatest = (await invoke(d, "read_digest", {
      corpus: "minor-fixes-wg",
      kind: "drafts",
    })) as any;
    expect(digestLatest.items.map((x: any) => x.id)).toEqual(["drafts/draft-test-proto-01"]);

    // bounded() preserves top-level matches/scanned metadata when trimming oversized items[].
    const { bounded } = await import("../src/worker");
    const trimmed = bounded(
      {
        matches: 50,
        scanned: 200,
        items: Array.from({ length: 50 }, (_, i) => ({ id: `doc/${i}`, text: "x".repeat(600) })),
      },
      4000,
    ) as any;
    expect(trimmed.matches).toBe(50);
    expect(trimmed.scanned).toBe(200);
    expect(trimmed.partial).toBe(true);
    expect(trimmed.items.length).toBeGreaterThan(0);
    expect(trimmed.items.length).toBeLessThan(50);
  });
});
