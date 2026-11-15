import { env as bindings } from "cloudflare:workers";
import {
  runDurableObjectAlarm,
  runInDurableObject,
  reset,
} from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../src/worker";
import { corpusClient, type Env } from "../src/env";
import { sharedFetch } from "../src/fetch";
import { definitions, invoke } from "../src/tools";
import type { Corpus } from "../src/corpus";
import { SharedFetch } from "../src/fetch";
import { gzip, sha256, tar } from "./tar";

const env = bindings as unknown as Env;
const responses = new Map<
  string,
  {
    status: number;
    body: string | Uint8Array<ArrayBuffer>;
    headers?: Record<string, string>;
  }[]
>();
const fetchMock = {
  get: (origin: string) => ({
    intercept: ({ path }: { path: string }) => ({
      reply: (
        status: number,
        body: string | Uint8Array<ArrayBuffer>,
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
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.href
          : input.url;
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
  for (let i = 0; i < 3 + missing.length; i++)
    await runDurableObjectAlarm(stub);
  return c;
}
describe("shared storage and publication", () => {
  it("embeds overlapping batches only once per distinct text and reuses persisted vectors", async () => {
    const stub = env.UPSTREAM.get(env.UPSTREAM.idFromName("embedding-test"));
    const result = await runInDurableObject(stub, async (_instance, state) => {
      const inputs: string[] = [];
      const ai = {
        run: async (_model: string, args: { text: string[] }) => {
          inputs.push(...args.text);
          return { data: args.text.map(() => Array(384).fill(0.1)) };
        },
      } as unknown as Ai;
      const service = new SharedFetch(state, { ...env, AI: ai });
      const results = await Promise.all([
        service.embeddings(["alpha", "beta"]),
        service.embeddings(["beta", "gamma"]),
      ]);
      await service.embeddings(["alpha", "gamma"]);
      return { inputs, dimensions: results[0][0].length };
    });
    expect(result.inputs.sort()).toEqual(["alpha", "beta", "gamma"]);
    expect(result.dimensions).toBe(384);
  });
  it("coalesces simultaneous cold fetches for different consumers", async () => {
    fetchMock
      .get("https://datatracker.ietf.org")
      .intercept({ path: "/api/v1/group/group/?acronym=httpbis" })
      .reply(200, '{"objects":[]}');
    const results = await Promise.all(
      Array.from({ length: 20 }, () =>
        sharedFetch(
          env,
          "https://datatracker.ietf.org/api/v1/group/group/?acronym=httpbis",
        ),
      ),
    );
    expect(new Set(results.map((x) => x.body)).size).toBe(1);
    expect(
      (
        await sharedFetch(
          env,
          "https://datatracker.ietf.org/api/v1/group/group/?acronym=httpbis",
        )
      ).body,
    ).toBe(results[0].body);
  });
  it("gathers real writer output and reads it through tools", async () => {
    const c = await gather();
    expect((await c.status()).job?.state).toBe("done");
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
    const started = await c.start({ name: "test-rfc", rfcs: [99999] });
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
  it("enforces an atomic global execution budget across simultaneous clients", async () => {
    const registry = corpusClient(env, "_registry");
    const accepted = await Promise.all(
      Array.from({ length: 20 }, () => registry.reserveExecution(3)),
    );
    expect(accepted.filter(Boolean)).toHaveLength(3);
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
  it("advertises code mode and bundled resources without operator mutations", async () => {
    const response = await rpc("tools/list", {});
    expect(response.status).toBe(200);
    expect(response.body.result.tools.map((t: any) => t.name)).toEqual([
      "search",
      "execute",
    ]);
    expect(definitions(env)).toHaveProperty("start_gather");
    expect(definitions(env)).not.toHaveProperty("stop_gather");
    const resources = await rpc("resources/list", {});
    expect(
      resources.body.result.resources.some((r: any) =>
        r.uri.includes("ietf-reviewing/SKILL.md"),
      ),
    ).toBe(true);
  });
  it("exposes direct tools when the paid Worker Loader is unavailable", async () => {
    const response = await rpc("tools/list", {}, { ...env, LOADER: undefined });
    const names = response.body.result.tools.map((t: any) => t.name);
    expect(names).toContain("search_corpus");
    expect(names).not.toContain("execute");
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
  it("rejects unauthenticated mutation, cross-origin requests and oversized bodies", async () => {
    expect(
      (
        await worker.fetch(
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
        await worker.fetch(
          new Request("https://test/mcp", {
            headers: { origin: "https://attacker.example" },
          }),
          env,
        )
      ).status,
    ).toBe(403);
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
});

const alarm = (name: string) =>
  runDurableObjectAlarm(env.CORPUS.get(env.CORPUS.idFromName(name)));

describe("public gathering and derived records", () => {
  it("lets anyone gather a missing corpus, reuses a fresh one, and enforces the daily budget", async () => {
    const remote = fetchMock.get("https://www.rfc-editor.org");
    remote
      .intercept({ path: "/rfc/rfc9111.json" })
      .reply(200, JSON.stringify({ title: "HTTP Caching" }));
    remote.intercept({ path: "/rfc/rfc9111.txt" }).reply(200, "1. Intro\nx");
    const limited = { ...env, DAILY_GATHERS: "1" };
    const job = (await invoke(definitions(limited), "start_gather", {
      name: "public-rfc",
      rfcs: [9111],
    })) as { state: string };
    expect(job.state).toBe("running");
    for (let i = 0; i < 4; i++) await alarm("public-rfc");
    expect(
      await invoke(definitions(limited), "start_gather", {
        name: "public-rfc",
        rfcs: [9111],
      }),
    ).toMatchObject({ reused: true });
    await expect(
      invoke(definitions(limited), "start_gather", {
        name: "other-rfc",
        rfcs: [1],
      }),
    ).rejects.toThrow("budget");
    await expect(
      invoke(definitions(env), "start_gather", { name: "rfcs" }),
    ).rejects.toThrow("operator");
    expect(
      (await corpusClient(env, "_registry").list()).map((c) => c.name),
    ).toContain("public-rfc");
  });
  it("searches with linear-time regex and reports what was scanned", async () => {
    await gather();
    const result = (await invoke(definitions(env), "grep_corpus", {
      corpus: "test-rfc",
      pattern: "cache\\s+SECRETS",
      regex: true,
    })) as any;
    expect(result).toMatchObject({ scanned: 1, total: 1, nextOffset: null });
    expect(result.items[0].hits).toEqual([
      { line: 4, text: "Do not cache secrets." },
    ]);
    await expect(
      invoke(definitions(env), "grep_corpus", {
        corpus: "test-rfc",
        pattern: "(a)\\1",
        regex: true,
      }),
    ).rejects.toThrow("Invalid regex");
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
    expect(
      await invoke(definitions(env), "get_rfc_info", { rfc: 9111 }),
    ).toMatchObject({
      title: "HTTP Caching",
      references: { normative: [2119, 9110], informative: [] },
      citedBy: { normative: [9110], informative: [9112], count: 2 },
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
    expect((await c.status()).job?.state).toBe("done");
    const found = (await invoke(definitions(env), "find_person", {
      corpus: "people-test",
      query: "mnot",
    })) as any;
    expect(found.items[0]).toMatchObject({
      id: "people/103881",
      metadata: { github: ["mnot"], linkedBy: "datatracker" },
    });
    expect(
      (await c.count({ person: "people/103881", kind: "issues" })).count,
    ).toBe(1);
    expect((await c.count({ kind: "identity-links" })).count).toBe(0);
  });
});

describe("seed snapshots", () => {
  async function seedStore(
    name: string,
    bundle: Uint8Array<ArrayBuffer>,
    checksum?: string,
  ) {
    const store = fetchMock.get("https://seed-store.mnot.net");
    store
      .intercept({ path: "/v11/index.json" })
      .reply(200, JSON.stringify({ schema_version: 11, corpora: [{ name }] }));
    store.intercept({ path: `/v11/${name}/manifest.json` }).reply(
      200,
      JSON.stringify({
        version: "1",
        bundle: `${name}/${name}-1.tar.gz`,
        bundle_sha256: checksum ?? (await sha256(bundle)),
      }),
    );
    store
      .intercept({ path: `/v11/${name}/${name}-1.tar.gz` })
      .reply(200, bundle);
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
        [
          "topics.json",
          JSON.stringify({ clusters: [{ label: "hello", size: 1 }] }),
        ],
      ]),
    );
  it("publishes a verified seed first, then starts the full gather", async () => {
    await seedStore("seedwg", await bundle());
    const c = corpusClient(env, "seedwg");
    expect(await c.start({ name: "seedwg" })).toMatchObject({ seed: true });
    await alarm("seedwg"); // import pass
    await alarm("seedwg"); // publish, then queue the full gather
    expect((await c.count({ kind: "threads" })).count).toBe(2);
    expect((await c.count({ kind: "topics" })).count).toBe(1);
    expect((await c.get("drafts/draft-ietf-x-00"))?.text).toBe("Draft text");
    const status = await c.status();
    expect(status.publication).toHaveLength(1);
    expect(status.job).toMatchObject({ state: "running" });
    expect(status.job?.seed).toBeUndefined();
    await c.stop();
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
