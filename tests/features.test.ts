import { describe, expect, it } from "vitest";
import { seedDocuments, seedWanted, tarFiles } from "../src/seed";
import { consolidate, parseSeedPeopleDigest, peopleDocuments } from "../src/people";
import { kmeans, topicDocuments, topTerms } from "../src/topics";
import { windowText } from "../src/domain";
import { buildVectorFilter, chunkDocument, MAX_CHUNK_CHARS } from "../src/embeddings";
import { gzip, tar } from "./tar";

const thread = `# Next meeting?

**Span:** 2025-09-11 → 2025-09-12

## Messages

### [1] 2025-09-11 23:01 — Christopher Patton (Author of draft-ietf-ppm-dap)

_Subject:_ [Ppm] Next meeting?
_Archived-At:_ https://mailarchive.ietf.org/arch/msg/ppm/abc

We're nearly done.

### [2] 2025-09-12 08:00 — Sam Weiler

Agreed.
`;

describe("seed import", () => {
  it("streams PAX archives, skipping unwanted bodies without buffering them", async () => {
    const long = `files/threads/${"x".repeat(120)}.md`;
    const bytes = await gzip(
      tar([
        ["embeddings.db", "B".repeat(5000)],
        [long, "long path"],
        ["files/drafts/draft-a-00.txt", "draft text"],
      ]),
    );
    const seen: string[] = [];
    const files = [];
    for await (const f of tarFiles(
      new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip")),
      (index, path, size) => {
        seen.push(`${index}:${path}:${size}`);
        return seedWanted(path, size);
      },
    ))
      files.push(f);
    expect(seen).toEqual([
      "0:embeddings.db:5000",
      `1:${long}:9`,
      "2:files/drafts/draft-a-00.txt:10",
    ]);
    expect(files.map((f) => [f.index, f.text])).toEqual([
      [1, "long path"],
      [2, "draft text"],
    ]);
  });
  it("maps seed files onto the record model", () => {
    const messages = seedDocuments("ppm", "files/threads/2025-09-11-next.md", thread);
    expect(messages).toHaveLength(2);
    expect(messages[0]).toMatchObject({
      id: "threads/seed/2025-09-11-next/1",
      kind: "threads",
      author: "Christopher Patton",
      date: "2025-09-11T23:01:00Z",
      url: "https://mailarchive.ietf.org/arch/msg/ppm/abc",
      thread: "threads/seed/2025-09-11-next",
    });
    const [issue] = seedDocuments(
      "httpbis",
      "files/issues/httpwg-http-extensions/7.md",
      "# Issue #7: x\n\n**URL:** https://github.com/httpwg/http-extensions/issues/7  \n**State:** CLOSED  \n**Opened by:** Roberto Polli (Author of rfc9530) on 2019-12-06 16:53  \n**Labels:** editorial, digest-headers\n",
    );
    expect(issue).toMatchObject({
      kind: "issues",
      state: "closed",
      author: "Roberto Polli",
      date: "2019-12-06",
      labels: ["editorial", "digest-headers"],
      url: "https://github.com/httpwg/http-extensions/issues/7",
    });
    expect(
      seedDocuments(
        "ppm",
        "topics.json",
        JSON.stringify({
          clusters: [{ label: "vdaf", terms: ["vdaf"], size: 3 }],
        }),
      )[0],
    ).toMatchObject({ id: "topics/0", kind: "topics", title: "vdaf" });
    expect(
      seedDocuments(
        "ppm",
        "files/meetings/ietf118/polls/202311071300.md",
        "# Polls\n\n**Source:** https://datatracker.ietf.org/meeting/118/materials/polls-118-ppm-202311071300  \n",
      )[0],
    ).toMatchObject({
      kind: "polls",
      date: "2023-11-07",
      url: "https://datatracker.ietf.org/meeting/118/materials/polls-118-ppm-202311071300",
    });
    expect(seedWanted("files/github/repo.json", 10)).toBe(false);
    expect(seedWanted("embeddings.db", 10)).toBe(false);
    expect(seedWanted("files/../x.md", 10)).toBe(false);

    // Preserves (reply to [N]) and (Role) tags on seeded threads.
    const threaded = seedDocuments(
      "httpbis",
      "files/threads/2026-01-test.md",
      [
        "# WGLC",
        "### [1] 2026-01-01 10:00 — Mark Nottingham (Chair)",
        "Opening WGLC.",
        "### [2] 2026-01-01 11:00 — Marius Kleidl (Editor of draft-ietf-httpbis-resumable-upload) (reply to [1])",
        "Looks ready.",
      ].join("\n"),
    );
    expect(threaded[0]).toMatchObject({
      author: "Mark Nottingham",
      labels: ["Chair"],
      metadata: expect.objectContaining({ role: "Chair", roles: ["Chair"] }),
    });
    expect(threaded[1]).toMatchObject({
      author: "Marius Kleidl",
      replyTo: "threads/seed/2026-01-test/1",
      labels: ["Editor"],
    });

    const parsedPeople = parseSeedPeopleDigest(`
## Working Group leadership (2)
| Role | Name | Affiliation | Email |
|---|---|---|---|
| Chair | Mark Nottingham | Cloudflare (draft) | mnot@fastly.com |
| Area Director | Mike Bishop | Akamai (draft) | mbishop@evequefou.be |

## Document authors / editors (1)
| Name | Documents | Affiliation | Email |
|---|---|---|---|
| Annabelle Backman | draft-ietf-httpbis-message-signatures (ed.) | Amazon (draft) | richanna@amazon.com |
`);
    expect(parsedPeople.leadership).toHaveLength(2);
    expect(parsedPeople.people.find((p) => p.name === "Annabelle Backman")).toMatchObject({
      roles: ["Editor", "Author"],
      affiliation: "Amazon (draft)",
    });
  });
});

describe("people", () => {
  it("links aliases by Datatracker id, then by identical multi-word names", () => {
    const people = consolidate(
      [
        { alias: "Mark Nottingham <mnot@mnot.net>", count: 5 },
        {
          alias: "Mark Nottingham via Datatracker <noreply@ietf.org>",
          count: 1,
        },
        { alias: "mnot", count: 3 },
        { alias: "Mark <mark@example.com>", count: 1 },
        { alias: "Jane Doe <jane@a.example>", count: 2 },
        { alias: "Doe, Jane <jane@b.example>", count: 1 },
      ],
      [
        { alias: "Mark Nottingham <mnot@mnot.net>", personId: "103881" },
        { alias: "mnot", personId: "103881" },
        { alias: "unrelated", personId: "1" },
      ],
    );
    const mark = people.find((p) => p.personId === "103881")!;
    expect(mark.aliases.sort()).toEqual([
      "Mark Nottingham <mnot@mnot.net>",
      "Mark Nottingham via Datatracker <noreply@ietf.org>",
      "mnot",
    ]);
    expect(mark).toMatchObject({
      name: "Mark Nottingham",
      github: ["mnot"],
      records: 9,
    });
    // One-word names are too weak to merge on.
    expect(people.find((p) => p.aliases.includes("Mark <mark@example.com>"))!.aliases).toHaveLength(
      1,
    );
    expect(people.find((p) => p.name === "Jane Doe")!.emails.sort()).toEqual([
      "jane@a.example",
      "jane@b.example",
    ]);
    const docs = peopleDocuments(people);
    expect(new Set(docs.map((d) => d.id)).size).toBe(docs.length);
    expect(docs.find((d) => d.id === "people/103881")).toBeDefined();
  });
});

describe("topics", () => {
  it("clusters separable vectors deterministically and labels them by title", () => {
    const vec = (x: number, y: number) => new Float32Array([x, y, 0]);
    const vectors = [
      vec(1, 0.1),
      vec(1, 0),
      vec(0.9, 0.05),
      vec(0, 1),
      vec(0.1, 1),
      vec(0.05, 0.9),
    ];
    const a = kmeans(vectors, 2);
    expect(a).toEqual(kmeans(vectors, 2));
    expect(new Set(a.slice(0, 3)).size).toBe(1);
    expect(new Set(a.slice(3)).size).toBe(1);
    expect(a[0]).not.toBe(a[3]);
    const titles = [
      "Re: cache invalidation",
      "cache invalidation proposal",
      "[httpbis] cache keys",
      "cookie syntax",
      "cookie prefixes",
      "cookies and SameSite",
    ];
    expect(topTerms(titles.slice(0, 3), titles, 1)).toEqual(["cache"]);
    const docs = topicDocuments(
      titles.map((title, i) => ({
        id: `u${i}`,
        title,
        date: `2026-01-0${i + 1}`,
      })),
      a,
    );
    expect(docs).toHaveLength(2);
    expect(docs.map((d) => d.metadata!.size)).toEqual([3, 3]);
  });
});

describe("semantic chunker and filters", () => {
  it("chunks by section with exact 1-indexed line ranges matching windowText and skips non-indexable kinds", () => {
    const rfc = [
      "",
      "",
      "",
      "Network Working Group",
      "",
      "1. Introduction",
      "HTTP caching saves bandwidth.",
      "",
      "2. Security Considerations",
      ...Array.from({ length: 40 }, (_, i) => `Line ${i + 1}: ${"x".repeat(45)}`),
    ].join("\n");
    const chunks = chunkDocument("rfcs", rfc);
    expect(chunks.length).toBeGreaterThan(2);
    expect(chunks.map((c) => c.startLine).slice(0, 3)).toEqual([4, 6, 9]);
    for (const c of chunks) {
      expect(c.text.length).toBeLessThanOrEqual(MAX_CHUNK_CHARS);
      expect(windowText(rfc, c.startLine, c.endLine - c.startLine + 1).text).toBe(c.text);
    }
    expect(chunkDocument("threads", "A".repeat(3000) + "\nnext")).toEqual([
      { text: "A".repeat(MAX_CHUNK_CHARS), startLine: 1, endLine: 1 },
      { text: "next", startLine: 2, endLine: 2 },
    ]);
    expect(chunkDocument("people", "Alice")).toEqual([]);
    expect(chunkDocument("pulls", "PR body")).toEqual([]);
  });

  it("builds Vectorize filters strictly from indexed fields and excludes globs", () => {
    expect(
      buildVectorFilter({
        kind: "rfcs",
        file: "rfcs/rfc9111",
        since: "2022-01-01",
        until: "2026-12-31",
        author: "Mark",
        state: "closed",
        label: "editorial",
      }),
    ).toEqual({
      kind: { $eq: "rfcs" },
      document: { $eq: "rfcs/rfc9111" },
      date: { $gte: 20220101, $lte: 20261231 },
    });
    expect(buildVectorFilter({ file: "drafts/draft-foo-*" })).toBeUndefined();
  });
});
