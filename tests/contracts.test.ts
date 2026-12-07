import { env as bindings } from "cloudflare:workers";
import { reset, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Corpus } from "../src/corpus";
import { hash } from "../src/domain";
import { vectorId } from "../src/embeddings";
import type { Env } from "../src/env";
import { ietfMailList, processTask } from "../src/sources";
import { clearToolCaches, definitions, invoke } from "../src/tools";
import { bounded } from "../src/worker";

const env = bindings as unknown as Env;

type SeedDoc = {
  id: string;
  kind: string;
  title: string;
  text: string;
  url: string;
  date: string;
  author?: string;
  thread?: string;
  metadata?: Record<string, unknown>;
};

async function populateCorpus(corpus: string, version: string, published: string, docs: SeedDoc[]) {
  const stub = env.CORPUS.get(env.CORPUS.idFromName(corpus));
  await runInDurableObject(stub, async (_inst, state) => {
    state.storage.sql.exec("DELETE FROM publication");
    state.storage.sql.exec("INSERT INTO publication VALUES (?,?)", version, published);
    state.storage.sql.exec("DELETE FROM documents");
    state.storage.sql.exec("DELETE FROM search_fts");
    for (const d of docs) {
      const h = await hash(d.text);
      const row = state.storage.sql
        .exec<{ rowid: number }>(
          "INSERT INTO documents VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?) RETURNING rowid",
          version,
          d.id,
          d.kind,
          d.title,
          d.text,
          d.url,
          d.date,
          d.author ?? "",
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
        d.title,
        d.text,
      );
    }
  });
  return stub;
}

describe("domain contracts (seed x live parity, draft hygiene, upstream normalization)", () => {
  afterEach(async () => {
    vi.unstubAllGlobals();
    clearToolCaches();
    await reset();
  });

  for (const shape of ["live", "seed"] as const) {
    it(`preserves #N + repo lookup, role grep, metadata compaction, and snapshot provenance (${shape} shape)`, async () => {
      const corpus = `contract-${shape}`;
      const issueId =
        shape === "seed"
          ? "issues/seed/httpwg-http-extensions/2501"
          : "issues/httpwg/http-extensions/2501";
      const commentId = `${issueId}/comments/1`;
      const stalePublished = new Date(Date.now() - 10 * 86400_000).toISOString();

      await populateCorpus(corpus, `v-${shape}`, stalePublished, [
        {
          id: issueId,
          kind: "issues",
          title: "Issue #2501: Adopting byte range PATCH in resumable upload",
          text: "Discuss offset retrieval in resumable uploads",
          url: "https://github.com/httpwg/http-extensions/issues/2501",
          date: "2025-07-01T00:00:00Z",
          author: "editor1",
          thread: issueId,
        },
        {
          id: commentId,
          kind: "issues",
          title: `Comment on ${issueId}`,
          text: "Consensus in the room was to use a boolean parameter",
          url: "https://github.com/httpwg/http-extensions/issues/2501#issuecomment-1",
          date: "2025-07-02T00:00:00Z",
          author: "chairhandle",
          thread: issueId,
          metadata: {
            roles: ["Chair"],
            author_association: "MEMBER",
            user: { login: "chairhandle", avatar_url: "https://avatars/x" },
            reactions: { total_count: 2 },
            body: "Consensus in the room was to use a boolean parameter",
          },
        },
      ]);

      const d = definitions(env);
      const byShorthand = (await invoke(d, "read_file_section", {
        corpus,
        id: "#2501",
        repo: "httpwg/http-extensions",
      })) as any;
      expect(byShorthand.id).toBe(issueId);
      expect(byShorthand.published).toBe(stalePublished);
      expect(byShorthand.ageDays).toBeGreaterThanOrEqual(9);
      expect(byShorthand.stale).toBe(true);

      const comment = (await invoke(d, "read_file_section", { corpus, id: commentId })) as any;
      expect(comment.roles).toEqual(["Chair"]);
      expect(comment.metadata.user).toBeUndefined();
      expect(comment.metadata.reactions).toBeUndefined();
      expect(comment.metadata.body).toBeUndefined();
      expect(comment.metadata.author_association).toBe("MEMBER");

      const reGrep = (await invoke(d, "grep_corpus", {
        corpus,
        pattern: ".",
        regex: true,
        role: "Chair",
        kind: "issues",
      })) as any;
      expect(reGrep.matches).toBe(1);
      expect(reGrep.items[0].author).toBe("chairhandle");
      expect(reGrep.items[0].roles).toEqual(["Chair"]);
      expect(reGrep.items[0].hits).toHaveLength(1);
      expect(reGrep.published).toBe(stalePublished);

      const litGrep = (await invoke(d, "grep_corpus", {
        corpus,
        pattern: "boolean",
        role: "Chair",
        kind: "issues",
      })) as any;
      expect(litGrep.matches).toBe(1);
      expect(litGrep.items[0].roles).toEqual(["Chair"]);

      const byFile = (await invoke(d, "search_corpus", {
        corpus,
        query: "resumable boolean",
        kind: "issues",
        group_by: "file",
      })) as any;
      expect(byFile.items).toHaveLength(2);
    });
  }

  it("promotes superseded draft Vectorize hits to latest revision instead of triggering vectorize_empty, and hides old revisions by default", async () => {
    const corpus = "contract-drafts";
    const published = new Date().toISOString();
    const oldText = "Offset retrieval protocol in draft revision 00";
    const newText = "Offset retrieval protocol updated in draft revision 15";
    const oldHash = await hash(oldText);
    const stub = await populateCorpus(corpus, "v-drafts", published, [
      {
        id: "drafts/draft-ietf-httpbis-resumable-upload-00",
        kind: "drafts",
        title: "Resumable Uploads 00",
        text: oldText,
        url: "https://datatracker.ietf.org/doc/draft-ietf-httpbis-resumable-upload/00/",
        date: "2024-01-01",
      },
      {
        id: "drafts/draft-ietf-httpbis-resumable-upload-15",
        kind: "drafts",
        title: "Resumable Uploads 15",
        text: newText,
        url: "https://datatracker.ietf.org/doc/draft-ietf-httpbis-resumable-upload/15/",
        date: "2026-06-01",
      },
    ]);

    // Simulate pre-sweep Vectorize returning only the older -00 hit: resolveChunks promotes to -15 with semanticCount=1.
    const resolved = await runInDurableObject(stub, (inst) =>
      (inst as Corpus).resolveChunks(
        [
          {
            id: "drafts/draft-ietf-httpbis-resumable-upload-00",
            hash: oldHash,
            score: 0.88,
            startLine: 1,
            endLine: 1,
          },
        ],
        { limit: 5 },
        "completely unmatched lexical words",
      ),
    );
    expect(resolved.semanticCount).toBe(1);
    expect(resolved.items.map((x: { id: string }) => x.id)).toEqual([
      "drafts/draft-ietf-httpbis-resumable-upload-15",
    ]);
    expect(resolved.published).toBe(published);

    // Overview eligible count excludes superseded -00 revision.
    const ov = (await invoke(definitions(env), "overview", { corpus })) as any;
    expect(ov.indexing.eligible).toBe(1);
    expect(ov.published).toBe(published);

    // read_digest hides -00 by default and exposes both with include_old_revisions=true.
    const latestOnly = (await invoke(definitions(env), "read_digest", {
      corpus,
      kind: "drafts",
    })) as any;
    expect(latestOnly.items.map((x: any) => x.id)).toEqual([
      "drafts/draft-ietf-httpbis-resumable-upload-15",
    ]);
    const allRevs = (await invoke(definitions(env), "read_digest", {
      corpus,
      kind: "drafts",
      include_old_revisions: true,
    })) as any;
    expect(allRevs.items).toHaveLength(2);
  });

  it("normalizes Datatracker draft_status states and RFC number, and skips non-IETF mailing lists", async () => {
    expect(ietfMailList("web-bot-auth@ietf.org")).toBe("web-bot-auth");
    expect(ietfMailList("cfrg@irtf.org")).toBe("cfrg");
    expect(ietfMailList("ietf-http-wg@w3.org")).toBeUndefined();

    const w3cGroup = await processTask(
      {
        type: "group",
        url: "https://datatracker.ietf.org/api/v1/group/group/?acronym=httpbis",
      },
      async () => ({
        body: JSON.stringify({
          objects: [{ acronym: "httpbis", name: "HTTP", list_email: "ietf-http-wg@w3.org" }],
        }),
        type: "application/json",
        status: 200,
        fetchedAt: Date.now(),
      }),
    );
    expect(w3cGroup.tasks.filter((t) => t.type === "mail")).toHaveLength(0);

    const routes: Record<string, unknown> = {
      "https://datatracker.ietf.org/api/v1/doc/document/?limit=100&name=draft-ietf-ohai-ohttp": {
        objects: [
          {
            name: "draft-ietf-ohai-ohttp",
            rev: "10",
            title: "Oblivious HTTP",
            rfc: null,
            rfc_number: null,
            states: ["/api/v1/doc/state/3/", "/api/v1/doc/state/7/", "/api/v1/doc/state/41/"],
          },
        ],
      },
      "https://datatracker.ietf.org/api/v1/doc/state/?limit=500": {
        objects: [
          {
            resource_uri: "/api/v1/doc/state/3/",
            type: "/api/v1/doc/statetype/draft/",
            slug: "rfc",
            name: "RFC",
          },
          {
            resource_uri: "/api/v1/doc/state/7/",
            type: "/api/v1/doc/statetype/draft-iesg/",
            slug: "pub",
            name: "RFC Published",
          },
          {
            resource_uri: "/api/v1/doc/state/41/",
            type: "/api/v1/doc/statetype/draft-stream-ietf/",
            slug: "wg-lc",
            name: "In WG Last Call",
          },
        ],
      },
      "https://datatracker.ietf.org/api/v1/doc/relateddocument/?limit=100&relationship__slug=became_rfc&source__name=draft-ietf-ohai-ohttp":
        { objects: [{ target: "/api/v1/doc/document/rfc9458/" }] },
      "https://datatracker.ietf.org/api/v1/group/group/?acronym=webbotauth&limit=100": {
        objects: [
          {
            acronym: "webbotauth",
            name: "Web Bot Auth",
            type: "/api/v1/name/grouptypename/wg/",
            state: "/api/v1/name/groupstatename/active/",
            charter: "/api/v1/doc/document/charter-ietf-webbotauth/",
            list_email: "web-bot-auth@ietf.org",
            list_archive: "https://mailarchive.ietf.org/arch/browse/web-bot-auth/",
            list_subscribe: "https://www.ietf.org/mailman/listinfo/web-bot-auth",
          },
        ],
      },
      "https://datatracker.ietf.org/api/v1/group/role/?group__acronym=webbotauth&limit=100&name__in=chair%2Cad%2Csecr":
        {
          objects: [
            {
              name: "/api/v1/name/rolename/ad/",
              person: "/api/v1/person/person/116439/",
              email: "/api/v1/person/email/mbishop@evequefou.be/",
            },
          ],
        },
      "https://datatracker.ietf.org/api/v1/person/person/116439/": {
        name: "Mike Bishop",
        ascii: "Mike Bishop",
      },
      "https://queue.rfc-editor.org/api/v1/queue/index.json": { items: [] },
    };
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const u = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (u in routes) {
          return new Response(JSON.stringify(routes[u]), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response(`Not found: ${u}`, { status: 404 });
      }),
    );

    const status = (await invoke(definitions(env), "draft_status", {
      name: "draft-ietf-ohai-ohttp-10",
    })) as any;
    expect(status.items[0]).toMatchObject({
      name: "draft-ietf-ohai-ohttp",
      rev: "10",
      status: "RFC Published",
      wgState: "In WG Last Call",
      rfc: 9458,
    });

    const grp = (await invoke(definitions(env), "get_group_info", { group: "webbotauth" })) as any;
    expect(grp.items[0]).toMatchObject({
      acronym: "webbotauth",
      type: "wg",
      state: "active",
      charterUrl: "https://datatracker.ietf.org/doc/charter-ietf-webbotauth/",
      ad: { name: "Mike Bishop", email: "mbishop@evequefou.be" },
    });

    // overview resolves email-only AD leadership names via Datatracker person lookup.
    await populateCorpus("contract-ad", "v-ad", new Date().toISOString(), [
      {
        id: "roles/14302",
        kind: "roles",
        title: "/api/v1/name/rolename/ad/",
        text: "{}",
        url: "https://datatracker.ietf.org/api/v1/group/role/14302/",
        date: "",
        metadata: {
          name: "/api/v1/name/rolename/ad/",
          person: "/api/v1/person/person/116439/",
          email: "/api/v1/person/email/mbishop@evequefou.be/",
        },
      },
    ]);
    const ovAd = (await invoke(definitions(env), "overview", { corpus: "contract-ad" })) as any;
    expect(ovAd.leadership[0]).toMatchObject({ name: "Mike Bishop", role: "Area Director" });
    expect(ovAd.leadership[0].personId).toBeUndefined();
  });

  it("preserves top-level counts when bounded() trims oversized items[] payloads", () => {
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

  it("backfills vector_chunks locally and resolves Vectorize returnMetadata=none hits in 1 DO RPC", async () => {
    const corpus = "contract-vchunks";
    const text = "Line 1 intro\nLine 2 HTTP message signatures details";
    const h = await hash(text);
    const stub = await populateCorpus(corpus, "v-vc", new Date().toISOString(), [
      {
        id: "drafts/draft-test-vc-01",
        kind: "drafts",
        title: "VC Draft",
        text,
        url: "https://datatracker.ietf.org/doc/draft-test-vc/01/",
        date: "2026-06-01",
      },
    ]);
    await runInDurableObject(stub, async (_i, s) => {
      await s.storage.put("job", {
        id: "v-vc",
        config: { name: corpus, group: corpus },
        state: "done",
        started: new Date().toISOString(),
        finished: new Date().toISOString(),
        completed: 1,
      });
      await s.storage.put("router_version", "v-vc");
      s.storage.sql.exec(
        "INSERT INTO vectors (id, hash, chunks, corpus, complete) VALUES (?,?,?,?,1)",
        "drafts/draft-test-vc-01",
        h,
        1,
        corpus,
      );
    });
    const vid = await vectorId(corpus, "drafts/draft-test-vc-01", h, 0);

    // Before backfill: resolveChunks signals needsMetadataFallback=true so semantic() falls back cleanly.
    const before = await runInDurableObject(stub, (inst) =>
      (inst as Corpus).resolveChunks([{ vid, score: 0.91 }], { limit: 5 }),
    );
    expect(before.needsMetadataFallback).toBe(true);

    // Run local backfill alarm (no AI / Vectorize upsert needed) and resolve via vector_chunks.
    await runInDurableObject(stub, async (inst) => {
      // Provide dummy VECTORS/AI check bypass via env only if bound; directly invoke alarm after kickIndex.
      const queued = await (inst as Corpus).kickIndex();
      expect(queued).toBe(true);
    });
    await runDurableObjectAlarm(stub);

    const after = await runInDurableObject(stub, (inst) =>
      (inst as Corpus).resolveChunks([{ vid, score: 0.91 }], { limit: 5 }),
    );
    expect(after.needsMetadataFallback).toBeUndefined();
    expect(after.semanticCount).toBe(1);
    expect(after.items[0]).toMatchObject({
      id: "drafts/draft-test-vc-01",
      startLine: 1,
      endLine: 2,
    });
  });

  it("ranks exact title matches #1 in search_rfcs(mode='index') and hybrid search even on long RFCs", async () => {
    const longFiller = "Detailed specification text covering encoding and parsing rules.\n".repeat(
      400,
    );
    await populateCorpus("rfcs", "v-rfc-title", new Date().toISOString(), [
      {
        id: "rfcs/rfc5752",
        kind: "rfcs",
        title: "Multiple Signatures in Cryptographic Message Syntax (CMS)",
        text: "HTTP message signatures and CMS multiple signatures for HTTP message signatures.",
        url: "https://www.rfc-editor.org/rfc/rfc5752.txt",
        date: "",
        metadata: { doc_id: "RFC5752", status: "PROPOSED STANDARD", pub_date: "January 2010" },
      },
      {
        id: "rfcs/rfc6376",
        kind: "rfcs",
        title: "DomainKeys Identified Mail (DKIM) Signatures",
        text: "HTTP message signatures and DKIM message signatures over HTTP.",
        url: "https://www.rfc-editor.org/rfc/rfc6376.txt",
        date: "",
        metadata: { doc_id: "RFC6376", status: "INTERNET STANDARD", pub_date: "September 2011" },
      },
      {
        id: "rfcs/rfc9421",
        kind: "rfcs",
        title: "HTTP Message Signatures",
        text: `Abstract\nThis document describes HTTP message signatures.\n${longFiller}`,
        url: "https://www.rfc-editor.org/rfc/rfc9421.txt",
        date: "",
        metadata: { doc_id: "RFC9421", status: "PROPOSED STANDARD", pub_date: "February 2024" },
      },
    ]);

    const defs = definitions(env);
    const idx = (await invoke(defs, "search_rfcs", {
      query: "HTTP message signatures",
      mode: "index",
      limit: 5,
    })) as any;
    expect(idx.items[0].rfc).toBe("RFC9421");
    expect(idx.items[0].score).toBeGreaterThan(idx.items[1].score);

    const scoped = (await invoke(defs, "search_rfcs", {
      query: "signatures",
      mode: "index",
      rfc: 6376,
    })) as any;
    expect(scoped.items.map((x: any) => x.rfc)).toEqual(["RFC6376"]);

    // Even when semantic hits favor shorter RFCs, exact title match wins hybrid RRF.
    const h6376 = await hash("HTTP message signatures and DKIM message signatures over HTTP.");
    const hybrid = await runInDurableObject(env.CORPUS.get(env.CORPUS.idFromName("rfcs")), (inst) =>
      (inst as Corpus).resolveChunks(
        [{ id: "rfcs/rfc6376", hash: h6376, score: 0.9, startLine: 1, endLine: 1 }],
        { limit: 5 },
        "HTTP message signatures",
      ),
    );
    expect(hybrid.items[0].id).toBe("rfcs/rfc9421");
  });

  it("skips oversized meeting materials, pauses on rate-limit cooldown, and retries transient timeouts", async () => {
    const corpus = "contract-resilience";
    const stub = env.CORPUS.get(env.CORPUS.idFromName(corpus));
    const seedJob = async (
      s: DurableObjectState,
      jobId: string,
      task: { type: string; url: string; data?: Record<string, unknown> },
    ) => {
      s.storage.sql.exec("DELETE FROM tasks");
      s.storage.sql.exec(
        "INSERT INTO tasks(job,task,done) VALUES (?,?,0)",
        jobId,
        JSON.stringify(task),
      );
      await s.storage.put("job", {
        id: jobId,
        config: { name: corpus, group: corpus },
        state: "running",
        started: new Date().toISOString(),
        completed: 0,
      });
    };

    // 1. Oversized meeting slide (>8 MiB) is skipped rather than failing the gather.
    await runInDurableObject(stub, async (_i, s) => {
      await seedJob(s, "j-mat", {
        type: "text",
        url: "https://datatracker.ietf.org/meeting/121/materials/slides-121-test-huge",
        data: {
          id: "meetings/121/slides-121-test-huge",
          kind: "slides",
          title: "Huge",
          url: "https://datatracker.ietf.org/meeting/121/materials/slides-121-test-huge",
        },
      });
      // Seed one real doc so publishJob succeeds after skipping the oversized slide.
      s.storage.sql.exec(
        "INSERT INTO documents VALUES ('j-mat','groups/test','groups','Test','{}','https://datatracker.ietf.org/group/test/about/','','','','','','[]','{}','h1')",
      );
      const fakeUpstream = {
        idFromName: (n: string) => env.UPSTREAM.idFromName(n),
        get: () => ({
          get: async () => {
            throw new Error("Failure: Error: Source exceeds 8 MiB; narrow the page or date window");
          },
        }),
      } as unknown as DurableObjectNamespace;
      const c = new Corpus(s, { ...env, UPSTREAM: fakeUpstream });
      await c.alarm();
      const st = await c.status();
      expect(st.job?.state).toBe("done");
      expect(st.job?.skipped).toContain(
        "https://datatracker.ietf.org/meeting/121/materials/slides-121-test-huge",
      );
    });

    // 2. Upstream rate-limit cooldown pauses the gather without failing or dropping staged tasks.
    await runInDurableObject(stub, async (_i, s) => {
      await seedJob(s, "j-rl", {
        type: "github",
        url: "https://api.github.com/repos/org/repo/issues?state=all&per_page=100&page=1",
        data: { repo: "org/repo" },
      });
      const until = new Date(Date.now() + 600_000).toISOString();
      const fakeUpstream = {
        idFromName: (n: string) => env.UPSTREAM.idFromName(n),
        get: () => ({
          get: async () => {
            throw new Error(`Failure: Upstream cooling down until ${until}`);
          },
        }),
      } as unknown as DurableObjectNamespace;
      const c = new Corpus(s, { ...env, UPSTREAM: fakeUpstream });
      await c.alarm();
      const st = await c.status();
      expect(st.job?.state).toBe("running");
      expect(st.job?.phase).toBe("rate-limited");
      expect(st.pending).toBe(1);
      expect(await s.storage.getAlarm()).toBeGreaterThan(Date.now() + 30_000);
    });

    // 3. Transient timeout retries up to 3 times before failing.
    await runInDurableObject(stub, async (_i, s) => {
      await seedJob(s, "j-to", {
        type: "text",
        url: "https://www.ietf.org/archive/id/draft-test-01.txt",
        data: {
          id: "drafts/draft-test-01",
          kind: "drafts",
          title: "Test",
          url: "https://www.ietf.org/archive/id/draft-test-01.txt",
        },
      });
      const fakeUpstream = {
        idFromName: (n: string) => env.UPSTREAM.idFromName(n),
        get: () => ({
          get: async () => {
            throw new Error("Failure: TimeoutError: The operation was aborted due to timeout");
          },
        }),
      } as unknown as DurableObjectNamespace;
      const c = new Corpus(s, { ...env, UPSTREAM: fakeUpstream });
      await c.alarm();
      expect((await c.status()).job?.state).toBe("running");
      await c.alarm();
      expect((await c.status()).job?.state).toBe("running");
      await c.alarm();
      expect((await c.status()).job?.state).toBe("running");
      await c.alarm();
      expect((await c.status()).job?.state).toBe("failed");
    });
  });

  it("chunks Vectorize deleteByIds to <= 100 ids per call during stale vector cleanup", async () => {
    const corpus = "contract-del100";
    const stub = await populateCorpus(corpus, "v-new", new Date().toISOString(), [
      {
        id: "groups/test",
        kind: "groups",
        title: "Test",
        text: "{}",
        url: "https://datatracker.ietf.org/group/test/about/",
        date: "",
      },
    ]);
    const batchSizes: number[] = [];
    const fakeVectors = {
      deleteByIds: async (ids: string[]) => {
        if (ids.length > 100)
          throw new Error(`VECTOR_DELETE_ERROR: max id count is 100, got ${ids.length}`);
        batchSizes.push(ids.length);
        return { count: ids.length };
      },
    } as unknown as VectorizeIndex;
    await runInDurableObject(stub, async (_i, s) => {
      await s.storage.put("job", {
        id: "v-new",
        config: { name: corpus, group: corpus },
        state: "done",
        started: new Date().toISOString(),
        finished: new Date().toISOString(),
        completed: 1,
      });
      await s.storage.put("router_version", "v-new");
      s.storage.sql.exec(
        "INSERT INTO vectors (id, hash, chunks, corpus, complete) VALUES ('drafts/old-00','oldhash',290,?,1)",
        corpus,
      );
      const c = new Corpus(s, { ...env, VECTORS: fakeVectors, EMBEDDINGS: "off" });
      await c.alarm();
      expect(s.storage.sql.exec("SELECT * FROM vectors").toArray()).toHaveLength(0);
    });
    expect(batchSizes).toEqual([100, 100, 90]);
  });
});
