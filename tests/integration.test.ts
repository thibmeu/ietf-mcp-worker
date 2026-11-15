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

const env = bindings as unknown as Env;
const responses = new Map<
  string,
  { status: number; body: string; headers?: Record<string, string> }[]
>();
const fetchMock = {
  get: (origin: string) => ({
    intercept: ({ path }: { path: string }) => ({
      reply: (
        status: number,
        body: string,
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
    expect(definitions(env)).not.toHaveProperty("start_gather");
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
    expect(names).not.toContain("start_gather");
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
