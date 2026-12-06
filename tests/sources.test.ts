import { Effect } from "effect";
import { expect, it } from "vitest";
import {
  discoverDraftRepos,
  discoverMailRepos,
  initialTasks,
  processTask,
  Upstream,
} from "../src/sources";
import slide from "./fixtures/slide.json";
it("extracts slide PDF text locally without an AI call", async () => {
  const result = await Effect.runPromise(
    processTask({
      type: "text",
      url: "https://datatracker.ietf.org/slide.pdf",
      data: {
        id: "slides/test",
        kind: "slides",
        title: "Test",
        url: "https://datatracker.ietf.org/slide.pdf",
      },
    }).pipe(
      Effect.provideService(Upstream, {
        get: () =>
          Effect.succeed({
            body: slide.base64,
            type: "application/pdf",
            status: 200,
            fetchedAt: 0,
          }),
      }),
    ),
  );
  expect(result.docs[0].text).toContain("IETF test slide");
});
it("preserves GitHub pagination, comment and pull-review gathering", async () => {
  const rows = Array.from({ length: 100 }, (_, i) => ({
    number: i + 1,
    title: `Issue ${i + 1}`,
    body: "text",
    html_url: `https://github.com/a/b/issues/${i + 1}`,
    comments: 1,
    comments_url: `https://api.github.com/repos/a/b/issues/${i + 1}/comments`,
    pull_request: i === 0 ? { url: "https://api.github.com/repos/a/b/pulls/1" } : undefined,
    user: { login: "alice" },
  }));
  const result = await Effect.runPromise(
    processTask({
      type: "github",
      url: "https://api.github.com/repos/a/b/issues?page=1&per_page=100",
      data: { repo: "a/b" },
    }).pipe(
      Effect.provideService(Upstream, {
        get: () =>
          Effect.succeed({
            body: JSON.stringify(rows),
            type: "application/json",
            status: 200,
            fetchedAt: 0,
          }),
      }),
    ),
  );
  expect(result.docs[0].kind).toBe("pulls");
  expect(result.tasks.some((t) => t.type === "pull")).toBe(true);
  expect(result.tasks.some((t) => t.type === "github" && t.url.includes("page=2"))).toBe(true);
  expect(result.tasks.filter((t) => t.type === "comments")).toHaveLength(100);
});
it("includes mail, transcripts, polls, resources and governance in group gathers", () => {
  const tasks = initialTasks({
    name: "httpbis",
    group: "httpbis",
    since: "2026-01-01",
  });
  expect(tasks.map((t) => t.type)).toEqual(
    expect.arrayContaining([
      "group",
      "documents",
      "sessions",
      "transcripts",
      "poll-list",
      "roles",
      "resources",
      "milestones",
      "history",
    ]),
  );
  expect(tasks.find((t) => t.type === "milestones")?.url).toContain(
    "/api/v1/group/groupmilestone/",
  );
  expect(tasks.some((t) => t.url.includes("/api/v1/doc/docextresource/"))).toBe(true);
  // Default mail window is 24 months when since is omitted.
  const defaultGroup = initialTasks({
    name: "webbotauth",
    group: "webbotauth",
  });
  const since = String(defaultGroup.find((t) => t.type === "group")?.data?.since);
  const ageDays = (Date.now() - Date.parse(since)) / 86400_000;
  expect(ageDays).toBeGreaterThan(720);
  expect(ageDays).toBeLessThan(740);
});
it("discovers GitHub organization repos and captures PR review comments and timestamps", async () => {
  const orgRes = await Effect.runPromise(
    processTask({
      type: "resources",
      url: "https://datatracker.ietf.org/api/v1/group/groupextresource/?group__acronym=httpbis",
    }).pipe(
      Effect.provideService(Upstream, {
        get: () =>
          Effect.succeed({
            body: JSON.stringify({
              objects: [{ id: 1, value: "https://github.com/httpwg/" }],
            }),
            type: "application/json",
            status: 200,
            fetchedAt: 0,
          }),
      }),
    ),
  );
  expect(orgRes.tasks).toContainEqual(
    expect.objectContaining({
      type: "github-org",
      url: "https://api.github.com/orgs/httpwg/repos?per_page=100&type=public&page=1",
    }),
  );
  const reposRes = await Effect.runPromise(
    processTask(orgRes.tasks[0]).pipe(
      Effect.provideService(Upstream, {
        get: () =>
          Effect.succeed({
            body: JSON.stringify([
              { full_name: "httpwg/http-core", fork: false },
              { full_name: "httpwg/forked", fork: true },
            ]),
            type: "application/json",
            status: 200,
            fetchedAt: 0,
          }),
      }),
    ),
  );
  expect(reposRes.tasks.map((t) => t.data?.repo)).toEqual(["httpwg/http-core"]);
  const pullRes = await Effect.runPromise(
    processTask({
      type: "pull",
      url: "https://api.github.com/repos/httpwg/http-core/pulls/5",
      data: { id: "pulls/httpwg/http-core/5" },
    }).pipe(
      Effect.provideService(Upstream, {
        get: () =>
          Effect.succeed({
            body: JSON.stringify({
              url: "https://api.github.com/repos/httpwg/http-core/pulls/5",
              title: "Fix",
              body: "Body",
              html_url: "https://github.com/httpwg/http-core/pull/5",
              updated_at: "2026-01-01T00:00:00Z",
              state: "open",
              user: { login: "alice" },
            }),
            type: "application/json",
            status: 200,
            fetchedAt: 0,
          }),
      }),
    ),
  );
  expect(pullRes.tasks.map((t) => t.data?.sub)).toEqual(["reviews", "review-comments"]);
  const reviewRes = await Effect.runPromise(
    processTask(pullRes.tasks[0]).pipe(
      Effect.provideService(Upstream, {
        get: () =>
          Effect.succeed({
            body: JSON.stringify([
              {
                id: 99,
                body: "",
                state: "APPROVED",
                submitted_at: "2026-01-02T12:00:00Z",
                html_url: "https://github.com/httpwg/http-core/pull/5#pullrequestreview-99",
                user: { login: "bob" },
              },
            ]),
            type: "application/json",
            status: 200,
            fetchedAt: 0,
          }),
      }),
    ),
  );
  expect(reviewRes.docs[0]).toMatchObject({
    id: "pulls/httpwg/http-core/5/reviews/99",
    date: "2026-01-02T12:00:00Z",
    text: "[APPROVED]",
  });
});
it("falls back to probing ietf-wg-<group> and <group> GitHub orgs when groupextresource has none", async () => {
  const emptyRes = await Effect.runPromise(
    processTask({
      type: "resources",
      url: "https://datatracker.ietf.org/api/v1/group/groupextresource/?group__acronym=webbotauth",
      data: { group: "webbotauth" },
    }).pipe(
      Effect.provideService(Upstream, {
        get: () =>
          Effect.succeed({
            body: JSON.stringify({ objects: [] }),
            type: "application/json",
            status: 200,
            fetchedAt: 0,
          }),
      }),
    ),
  );
  expect(emptyRes.tasks.map((t) => t.data?.org)).toEqual(["ietf-wg-webbotauth", "webbotauth"]);
  expect(emptyRes.tasks.every((t) => t.data?.optional === true)).toBe(true);
  const orgRepos = await Effect.runPromise(
    processTask(emptyRes.tasks[1]).pipe(
      Effect.provideService(Upstream, {
        get: () =>
          Effect.succeed({
            body: JSON.stringify([
              {
                full_name: "webbotauth/draft-ietf-webbotauth-httpsig-protocol",
                fork: false,
                archived: false,
                has_issues: true,
              },
              {
                full_name: "webbotauth/old",
                fork: false,
                archived: true,
                has_issues: true,
              },
              {
                full_name: "webbotauth/no-issues",
                fork: false,
                archived: false,
                has_issues: false,
              },
            ]),
            type: "application/json",
            status: 200,
            fetchedAt: 0,
          }),
      }),
    ),
  );
  expect(orgRepos.tasks.map((t) => t.data?.repo)).toEqual([
    "webbotauth/draft-ietf-webbotauth-httpsig-protocol",
  ]);
});
it("autodiscovers GitHub repos from draft preambles and mailing list threads without noise", async () => {
  const draftText = `
Abstract

   Protocol spec.

About This Document

   Source for this draft and an issue tracker can be found at
   https://github.com/webbotauth/draft-ietf-
   webbotauth-httpsig-protocol.
   Related label link https://github.com/mnot/I-D/labels/webbotauth-use-cases.

Status of This Memo

   Third-party implementation: https://github.com/cloudflare/web-bot-auth.
`;
  expect(discoverDraftRepos(draftText)).toEqual([
    "webbotauth/draft-ietf-webbotauth-httpsig-protocol",
  ]);
  const res = await Effect.runPromise(
    processTask({
      type: "text",
      url: "https://www.ietf.org/archive/id/draft-ietf-webbotauth-httpsig-protocol-01.txt",
      data: {
        id: "drafts/draft-ietf-webbotauth-httpsig-protocol-01",
        kind: "drafts",
        title: "Protocol",
        url: "https://www.ietf.org/archive/id/draft-ietf-webbotauth-httpsig-protocol-01.txt",
        metadata: { revision: "01", latest: true },
      },
    }).pipe(
      Effect.provideService(Upstream, {
        get: () =>
          Effect.succeed({
            body: draftText,
            type: "text/plain",
            status: 200,
            fetchedAt: 0,
          }),
      }),
    ),
  );
  expect(res.tasks.map((t) => t.data?.repo)).toEqual([
    "webbotauth/draft-ietf-webbotauth-httpsig-protocol",
  ]);
  expect(
    discoverMailRepos(
      [
        {
          id: "threads/1",
          kind: "threads",
          title: "Issue discussion",
          url: "https://mailarchive.ietf.org/arch/msg/web-bot-auth/1",
          text: "See https://github.com/webbotauth/draft-ietf-webbotauth-httpsig-protocol/issues/12 and https://github.com/ekr/draft-rescorla-webbotauth-anon. Also unrelated https://github.com/openssl/openssl/issues/1.",
        },
      ],
      "webbotauth",
    ),
  ).toEqual([
    "webbotauth/draft-ietf-webbotauth-httpsig-protocol",
    "ekr/draft-rescorla-webbotauth-anon",
  ]);
});
it("uses cache branch for transcripts and enqueues ietfminutes.org auto-minutes for IETF >= 112", async () => {
  const init = initialTasks({ name: "webbotauth", group: "webbotauth" });
  expect(init.find((t) => t.type === "transcripts")?.url).toContain("/git/trees/cache?recursive=1");
  const meetingRes = await Effect.runPromise(
    processTask({
      type: "meeting",
      url: "https://datatracker.ietf.org/api/v1/meeting/meeting/3913/",
      data: {
        group: "webbotauth",
        session: {
          id: 34443,
          group: "/api/v1/group/group/2488/",
          materials: ["/api/v1/doc/document/minutes-127-webbotauth-00/"],
        },
      },
    }).pipe(
      Effect.provideService(Upstream, {
        get: () =>
          Effect.succeed({
            body: JSON.stringify({ number: "127", date: "2026-11-18" }),
            type: "application/json",
            status: 200,
            fetchedAt: 0,
          }),
      }),
    ),
  );
  expect(meetingRes.tasks).toContainEqual(
    expect.objectContaining({
      type: "text",
      url: "https://ietfminutes.org/minutes/ietf127/webbotauth.txt",
      data: expect.objectContaining({
        id: "meetings/127/auto-minutes-127-webbotauth",
        kind: "auto-minutes",
        metadata: expect.objectContaining({
          unofficial: true,
          htmlUrl: "https://ietfminutes.org/minutes/ietf127/webbotauth.html",
        }),
      }),
    }),
  );
});
it("canonicalizes transferred GitHub repos using repository_url so redirects never duplicate issues", async () => {
  const res = await Effect.runPromise(
    processTask({
      type: "github",
      url: "https://api.github.com/repos/thibmeu/http-message-signatures-directory/issues?state=all&per_page=100&page=1",
      data: { repo: "thibmeu/http-message-signatures-directory" },
    }).pipe(
      Effect.provideService(Upstream, {
        get: () =>
          Effect.succeed({
            body: JSON.stringify([
              {
                number: 161,
                title: "ML-DSA support",
                body: "Body",
                repository_url:
                  "https://api.github.com/repos/webbotauth/draft-ietf-webbotauth-httpsig-protocol",
                html_url:
                  "https://github.com/webbotauth/draft-ietf-webbotauth-httpsig-protocol/issues/161",
                comments: 2,
                comments_url:
                  "https://api.github.com/repos/webbotauth/draft-ietf-webbotauth-httpsig-protocol/issues/161/comments",
                user: { login: "alice" },
              },
            ]),
            type: "application/json",
            status: 200,
            fetchedAt: 0,
          }),
      }),
    ),
  );
  expect(res.docs[0].id).toBe("issues/webbotauth/draft-ietf-webbotauth-httpsig-protocol/161");
  expect(res.tasks[0].data?.parent).toBe(
    "issues/webbotauth/draft-ietf-webbotauth-httpsig-protocol/161",
  );
});
it("normalizes Datatracker personextresource github_username URLs to plain logins", async () => {
  const res = await Effect.runPromise(
    processTask({
      type: "person-github",
      url: "https://datatracker.ietf.org/api/v1/person/personextresource/?name=github_username",
    }).pipe(
      Effect.provideService(Upstream, {
        get: () =>
          Effect.succeed({
            body: JSON.stringify({
              objects: [
                {
                  person: "/api/v1/person/person/119562/",
                  value: "https://github.com/DavidSchinazi",
                },
                {
                  person: "/api/v1/person/person/999/",
                  value: "@octocat/",
                },
              ],
            }),
            type: "application/json",
            status: 200,
            fetchedAt: 0,
          }),
      }),
    ),
  );
  expect(
    res.docs.map((d) => ({ id: d.id, alias: d.metadata?.alias, pid: d.metadata?.personId })),
  ).toEqual([
    { id: "identity-links/github/DavidSchinazi", alias: "DavidSchinazi", pid: "119562" },
    { id: "identity-links/github/octocat", alias: "octocat", pid: "999" },
  ]);
});
