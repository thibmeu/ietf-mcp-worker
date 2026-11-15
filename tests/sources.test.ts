import { Effect } from "effect";
import { expect, it } from "vitest";
import { processTask, Upstream, initialTasks } from "../src/sources";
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
    pull_request:
      i === 0 ? { url: "https://api.github.com/repos/a/b/pulls/1" } : undefined,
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
  expect(
    result.tasks.some((t) => t.type === "github" && t.url.includes("page=2")),
  ).toBe(true);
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
});
