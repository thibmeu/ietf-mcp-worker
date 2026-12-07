import { Buffer } from "node:buffer";
import type { CorpusConfig, Document, Task } from "./domain";
import type { CachedResponse } from "./fetch";
import { stripHtml } from "./mail";

export type UpstreamGet = (url: string, accept?: string, ttl?: number) => Promise<CachedResponse>;
export const DT = "https://datatracker.ietf.org";
export const api = (path: string, params: Record<string, string> = {}) => {
  const url = new URL(`/api/v1/${path}/`, DT);
  for (const [key, value] of Object.entries({ limit: "100", ...params }))
    url.searchParams.set(key, value);
  return url.href;
};
const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
export const ietfMailList = (email: unknown): string | undefined => {
  if (typeof email !== "string") return undefined;
  const at = email.lastIndexOf("@");
  if (at < 0 || !/^(?:ietf|irtf|iab)\.org$/i.test(email.slice(at + 1).trim())) return undefined;
  const list = email.slice(0, at).trim().toLowerCase();
  return /^[a-z0-9][a-z0-9._-]+$/.test(list) ? list : undefined;
};
export const githubRepoTask = (repo: string): Task => ({
  type: "github",
  url: `https://api.github.com/repos/${repo}/issues?state=all&per_page=100&page=1`,
  data: { repo },
});
/** Extract GitHub issue-tracker repos from a draft's About This Document / Discussion Venues preamble. */
export function discoverDraftRepos(text: string): string[] {
  const cut = text.search(/\r?\n(?:Status of This Memo|Table of Contents)\b/i);
  const head = (cut > 0 ? text.slice(0, cut) : text.slice(0, 4000))
    .slice(0, 4000)
    .replace(/([/-])\r?\n\s+/g, "$1");
  const repos = new Set<string>();
  const re = /https?:\/\/github\.com\/([\w.-]+\/[\w.-]+?)(?:\.git)?(?=\/issues\b|[.)>,;\s]|$)/gi;
  for (const m of head.matchAll(re)) repos.add(m[1]);
  return [...repos];
}
/** Extract group-owned or group-draft GitHub repos referenced in mailing list threads. */
export function discoverMailRepos(docs: Document[], group: string): string[] {
  const g = group.toLowerCase();
  const repos = new Set<string>();
  const re =
    /https?:\/\/github\.com\/([\w.-]+)\/([\w.-]+?)(?:\.git)?(?=\/(?:issues|pulls|pull)\b|[.)>,;\s]|$)/gi;
  for (const d of docs) {
    for (const m of d.text.matchAll(re)) {
      const owner = m[1].toLowerCase();
      const name = m[2].toLowerCase();
      if (
        owner === g ||
        owner === `ietf-wg-${g}` ||
        (name.startsWith("draft-") && name.includes(`-${g}`))
      )
        repos.add(`${m[1]}/${m[2]}`);
    }
  }
  return [...repos];
}
const defaultSince = () => {
  const d = new Date();
  d.setUTCFullYear(d.getUTCFullYear() - 2);
  return d.toISOString().slice(0, 10);
};
export function initialTasks(config: CorpusConfig): Task[] {
  const tasks: Task[] = [];
  if (config.group)
    tasks.push(
      {
        type: "group",
        url: api("group/group", { acronym: config.group }),
        data: { since: config.since ?? defaultSince() },
      },
      {
        type: "documents",
        url: api("doc/document", {
          group__acronym: config.group,
          type: "draft",
        }),
      },
      {
        type: "documents",
        url: api("doc/document", {
          name__contains: `-${config.group}`,
          type: "draft",
        }),
      },
      {
        type: "sessions",
        url: api("meeting/session", {
          group__acronym: config.group,
          ...(config.since ? { meeting__date__gte: config.since } : {}),
        }),
        data: { group: config.group },
      },
      {
        type: "milestones",
        url: api("group/groupmilestone", { group__acronym: config.group }),
      },
      {
        type: "history",
        url: api("group/groupevent", { group__acronym: config.group }),
      },
      {
        type: "roles",
        url: api("group/role", { group__acronym: config.group }),
      },
      {
        type: "draft-authors",
        url: api("doc/documentauthor", { document__group__acronym: config.group }),
      },
      {
        type: "resources",
        url: api("group/groupextresource", { group__acronym: config.group }),
        data: { group: config.group },
      },
      {
        type: "resources",
        url: api("doc/docextresource", { doc__group__acronym: config.group }),
      },
      {
        type: "poll-list",
        url: api("doc/document", {
          group__acronym: config.group,
          type: "polls",
        }),
      },
      {
        type: "transcripts",
        url: "https://api.github.com/repos/ietf-minutes/ietf-minutes-data/git/trees/cache?recursive=1",
        data: { group: config.group, since: config.since },
      },
    );
  for (const name of config.drafts ?? [])
    tasks.push({ type: "documents", url: api("doc/document", { name }) });
  for (const repo of config.repos ?? [])
    tasks.push({
      type: "github",
      url: `https://api.github.com/repos/${repo}/issues?state=all&per_page=100&page=1`,
      data: { repo },
    });
  for (const rfc of config.rfcs ?? [])
    tasks.push({
      type: "rfc",
      url: `https://www.rfc-editor.org/rfc/rfc${rfc}.json`,
      data: { rfc },
    });
  for (const list of config.lists ?? [])
    tasks.push({
      type: "mail",
      url: list,
      data: { since: config.since ?? defaultSince() },
    });
  if (config.recentDays) {
    const cutoff = new Date(Date.now() - config.recentDays * 86400_000).toISOString().slice(0, 10);
    tasks.push({
      type: "submissions",
      url: api("submit/submission", {
        state: "posted",
        submission_date__gte: cutoff,
        order_by: "-id",
        ...(config.newDraftsOnly ? { rev: "00" } : {}),
      }),
    });
  }
  if (config.name === "rfcs")
    tasks.push({ type: "rfc-list", url: api("doc/document", { type: "rfc", order_by: "id" }) });
  if (config.name === "groups")
    tasks.push({
      type: "group",
      url: api("group/group", { type__in: "wg,rg,bof,ag", order_by: "id" }),
      data: { skipMail: true },
    });
  return tasks;
}
type Row = Record<string, any>;
export const slug = (value: unknown) =>
  String(value ?? "")
    .split("/")
    .filter(Boolean)
    .at(-1) ?? "";
export function parsePage(body: string): { rows: Row[]; next?: string } {
  const data = JSON.parse(body);
  return Array.isArray(data)
    ? { rows: data }
    : data.objects
      ? { rows: data.objects, next: data.meta?.next }
      : { rows: [data] };
}
export async function processTask(
  task: Task,
  get: UpstreamGet,
): Promise<{ docs: Document[]; tasks: Task[] }> {
  const response = await get(
    task.url,
    task.type === "text" ? "text/markdown, text/plain;q=0.9" : "application/json",
    task.type === "text" &&
      /^https:\/\/(?:raw\.githubusercontent\.com|www\.rfc-editor\.org\/rfc|www\.ietf\.org\/archive\/id)\//.test(
        task.url,
      )
      ? 86400
      : undefined,
  );
  const docs: Document[] = [],
    tasks: Task[] = [];
  if (task.type === "text") {
    const { optional: _optional, ...docData } = task.data as Record<string, unknown>;
    const data = docData as unknown as Document;
    const ctype = response.type.toLowerCase();
    if (
      !ctype.includes("pdf") &&
      (ctype.startsWith("image/") ||
        ctype.startsWith("audio/") ||
        ctype.startsWith("video/") ||
        ctype.includes("application/vnd.") ||
        ctype.includes("application/octet-stream") ||
        ctype.includes("application/zip") ||
        ctype.includes("application/msword") ||
        ctype.includes("application/powerpoint"))
    ) {
      return { docs, tasks };
    }
    let text = response.body;
    if (response.type.includes("pdf")) {
      const { extractText, getDocumentProxy } = await import("unpdf");
      const pdf = await getDocumentProxy(new Uint8Array(Buffer.from(response.body, "base64")), {
        maxImageSize: 16_777_216,
      });
      if (pdf.numPages > 300) {
        await pdf.cleanup();
        throw new Error("PDF exceeds 300 pages");
      }
      try {
        text = (await extractText(pdf, { mergePages: true })).text;
      } finally {
        await pdf.cleanup();
      }
    }
    if (response.type.includes("text/html")) text = stripHtml(text);
    docs.push({ ...data, text });
    if (data.kind === "drafts" && (data.metadata?.latest === true || !data.metadata?.revision)) {
      for (const repo of discoverDraftRepos(text)) tasks.push(githubRepoTask(repo));
    }
    return { docs, tasks };
  }
  if (task.type === "transcripts") {
    const tree = JSON.parse(response.body);
    if (tree.truncated) throw new Error("Transcript repository tree is incomplete");
    const pattern = new RegExp(
      `^transcripts/IETF(\\d*)-${escapeRegex(String(task.data!.group).toUpperCase())}-(\\d{8})-(\\d{4})\\.md$`,
      "i",
    );
    for (const row of tree.tree ?? []) {
      const match = pattern.exec(row.path);
      if (!match) continue;
      const date = `${match[2].slice(0, 4)}-${match[2].slice(4, 6)}-${match[2].slice(6, 8)}`;
      if (task.data?.since && date < String(task.data.since)) continue;
      const url = `https://raw.githubusercontent.com/ietf-minutes/ietf-minutes-data/${tree.sha}/${row.path}`;
      tasks.push({
        type: "text",
        url,
        data: {
          id: `meetings/${match[1] || "interim"}/${row.path}`,
          kind: "transcripts",
          title: row.path,
          date,
          url,
        },
      });
    }
    return { docs, tasks };
  }
  const page = parsePage(response.body);
  let foundGithub = Boolean(task.data?.foundGithub);
  for (const row of page.rows) {
    const title = String(row.title ?? row.name ?? row.desc ?? row.id ?? task.type);
    if (task.type === "person-email") {
      if (row.person)
        docs.push({
          id: `identity-links/${task.data!.alias}`,
          kind: "identity-links",
          title: String(task.data!.alias),
          text: "",
          url: new URL(row.person, DT).href,
          metadata: {
            alias: String(task.data!.alias),
            personId: slug(row.person),
          },
        });
    } else if (task.type === "person-github") {
      const login = String(row.value ?? "")
        .trim()
        .replace(/^https?:\/\/(?:www\.)?github\.com\//i, "")
        .replace(/^@/, "")
        .replace(/\/.*$/, "")
        .trim();
      if (row.person && login)
        docs.push({
          id: `identity-links/github/${login}`,
          kind: "identity-links",
          title: login,
          text: "",
          url: new URL(row.person, DT).href,
          metadata: { alias: login, personId: slug(row.person) },
        });
    } else if (task.type === "submissions") {
      if (row.name && row.rev) {
        const url = `https://www.ietf.org/archive/id/${row.name}-${row.rev}.txt`;
        tasks.push({
          type: "text",
          url,
          data: {
            id: `drafts/${row.name}-${row.rev}`,
            kind: "drafts",
            title,
            url,
            date: row.submission_date ?? row.document_date,
            state: "posted",
            metadata: {
              name: row.name,
              rev: row.rev,
              pages: row.pages,
              words: row.words,
              abstract: row.abstract,
              group: row.group,
              replaces: row.replaces,
              submission_date: row.submission_date,
            },
          },
        });
      }
    } else if (task.type === "rfc-list") {
      const rfc = Number(String(row.name).replace(/^rfc/, ""));
      if (rfc)
        tasks.push({
          type: "rfc",
          url: `https://www.rfc-editor.org/rfc/rfc${rfc}.json`,
          data: { rfc },
        });
    } else if (task.type === "group") {
      docs.push({
        id: `groups/${row.acronym}`,
        kind: "groups",
        title: row.name,
        text: JSON.stringify(row),
        url: `${DT}/group/${row.acronym}/about/`,
        state: slug(row.state),
        metadata: row,
      });
      if (row.charter) tasks.push({ type: "charter", url: new URL(row.charter, DT).href });
      if (row.list_email && !task.data?.skipMail) {
        const list = ietfMailList(row.list_email);
        if (list) {
          tasks.push({
            type: "mail",
            url: list,
            data: {
              since: task.data?.since ?? defaultSince(),
              group: row.acronym,
            },
          });
          if (list !== row.acronym && list.length >= 4) {
            tasks.push({
              type: "documents",
              url: api("doc/document", { name__contains: `-${list}`, type: "draft" }),
            });
          }
        }
      }
    } else if (task.type === "charter") {
      const rev = String(row.rev).split("-")[0];
      const url = `https://www.ietf.org/charter/${row.name}-${rev}.txt`;
      tasks.push({
        type: "text",
        url,
        data: {
          id: `charters/${row.name}`,
          kind: "charters",
          title,
          url,
          metadata: row,
        },
      });
    } else if (task.type === "documents") {
      const states = (row.states ?? []).map(slug);
      const maxRev = Number.parseInt(String(row.rev ?? "0"), 10);
      const endRev = Number.isInteger(maxRev) && maxRev >= 0 ? maxRev : 0;
      for (let revision = 0; revision <= endRev; revision++) {
        const rev = String(revision).padStart(2, "0");
        const url = `https://www.ietf.org/archive/id/${row.name}-${rev}.txt`;
        tasks.push({
          type: "text",
          url,
          data: {
            id: `drafts/${row.name}-${rev}`,
            kind: "drafts",
            title,
            url,
            date: row.time,
            state: states.join(","),
            metadata: { ...row, revision: rev, latest: rev === row.rev },
          },
        });
      }
      tasks.push({
        type: "ballots",
        url: api("doc/ballotpositiondocevent", { doc__name: row.name }),
        data: { draft: row.name },
      });
    } else if (task.type === "sessions") {
      tasks.push({
        type: "meeting",
        url: new URL(row.meeting, DT).href,
        data: { session: row, group: task.data?.group },
      });
      tasks.push({
        type: "attendance",
        url: api("meeting/attended", { session: String(row.id) }),
      });
    } else if (task.type === "attendance") {
      docs.push({
        id: `attendance/${row.id}`,
        kind: "attendance",
        title: `Attendance ${row.id}`,
        text: JSON.stringify(row),
        url: new URL(row.resource_uri, DT).href,
        metadata: row,
      });
      if (row.person) tasks.push({ type: "people", url: new URL(row.person, DT).href });
    } else if (task.type === "resources") {
      docs.push({
        id: `resources/${row.id}`,
        kind: "resources",
        title,
        text: JSON.stringify(row),
        url: row.value ?? row.url ?? task.url,
        metadata: row,
      });
      const kindSlug = slug(row.name);
      const link = String(row.value ?? row.url ?? "")
        .trim()
        .replace(/\.git$/, "");
      const repoMatch =
        /^https?:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/?$/i.exec(link) ??
        (kindSlug === "github_repo" ? /^([\w.-]+\/[\w.-]+)$/.exec(link) : null);
      const orgMatch =
        /^https?:\/\/github\.com\/([\w.-]+)\/?$/i.exec(link) ??
        (kindSlug === "github_org" ? /^([\w.-]+)$/.exec(link) : null);
      if (repoMatch) {
        foundGithub = true;
        tasks.push({
          type: "github",
          url: `https://api.github.com/repos/${repoMatch[1]}/issues?state=all&per_page=100&page=1`,
          data: { repo: repoMatch[1] },
        });
      } else if (orgMatch) {
        foundGithub = true;
        tasks.push({
          type: "github-org",
          url: `https://api.github.com/orgs/${orgMatch[1]}/repos?per_page=100&type=public&page=1`,
          data: { org: orgMatch[1] },
        });
      }
    } else if (task.type === "github-org") {
      if (!row.fork && !row.archived && row.has_issues !== false && row.full_name)
        tasks.push({
          type: "github",
          url: `https://api.github.com/repos/${row.full_name}/issues?state=all&per_page=100&page=1`,
          data: { repo: row.full_name },
        });
    } else if (task.type === "poll-list") {
      const match = /^polls-(\d+)-/.exec(row.name);
      if (match) {
        const url = `${DT}/meeting/${match[1]}/materials/${row.name}`;
        tasks.push({
          type: "text",
          url,
          data: {
            id: `meetings/${match[1]}/${row.name}`,
            kind: "polls",
            title,
            url,
            date: row.time,
            metadata: row,
          },
        });
      }
    } else if (task.type === "meeting") {
      const session = task.data!.session as Row;
      const groupSlug =
        typeof task.data?.group === "string"
          ? task.data.group.toLowerCase()
          : slug(session.group).toLowerCase();
      const url = `${DT}/meeting/${row.number}/session/${slug(session.group)}`;
      docs.push({
        id: `sessions/${session.id}`,
        kind: "sessions",
        title: session.name ?? title,
        text: JSON.stringify({ ...session, meeting: row }),
        date: row.date,
        url,
        metadata: { ...session, meeting: row.number },
      });
      for (const material of session.materials ?? [])
        tasks.push({
          type: "material",
          url: new URL(material, DT).href,
          data: { meeting: row.number, date: row.date },
        });
      // Auto-generated Markdown minutes from ietfminutes.org (unofficial fallback, never replaces Datatracker minutes).
      if (
        /^\d+$/.test(String(row.number)) &&
        Number(row.number) >= 112 &&
        /^[a-z][a-z0-9._-]+$/.test(groupSlug)
      ) {
        const markdownUrl = `https://ietfminutes.org/minutes/ietf${row.number}/${groupSlug}.txt`;
        const htmlUrl = `https://ietfminutes.org/minutes/ietf${row.number}/${groupSlug}.html`;
        tasks.push({
          type: "text",
          url: markdownUrl,
          data: {
            optional: true,
            id: `meetings/${row.number}/auto-minutes-${row.number}-${groupSlug}`,
            kind: "auto-minutes",
            title: `Auto-generated minutes for IETF ${row.number} ${groupSlug} (ietfminutes.org, AI-generated, unofficial)`,
            url: markdownUrl,
            date: row.date,
            metadata: {
              meeting: row.number,
              group: groupSlug,
              source: "ietfminutes.org",
              unofficial: true,
              markdownUrl,
              htmlUrl,
            },
          },
        });
      }
    } else if (task.type === "material") {
      const kind = String(row.name).split("-")[0];
      if (["minutes", "agenda", "slides", "polls", "bluesheets", "chatlog"].includes(kind)) {
        const url = `${DT}/meeting/${task.data!.meeting}/materials/${row.name}`;
        tasks.push({
          type: "text",
          url,
          data: {
            id: `meetings/${task.data!.meeting}/${row.name}`,
            kind,
            title,
            url,
            date: task.data!.date,
            metadata: row,
          },
        });
      }
    } else if (task.type === "github") {
      const kind = row.pull_request ? "pulls" : "issues";
      // Use GitHub's canonical repo name so renamed/transferred repos collapse onto one ID.
      const repo =
        String(row.repository_url ?? "").split("/repos/")[1] ||
        /^https?:\/\/github\.com\/([\w.-]+\/[\w.-]+)\//i.exec(String(row.html_url ?? ""))?.[1] ||
        String(task.data!.repo);
      const id = `${kind}/${repo}/${row.number}`;
      const compactGh = (r: Row) => {
        const out: Record<string, any> = {};
        for (const k of [
          "number",
          "author_association",
          "state_reason",
          "comments",
          "draft",
          "merged",
          "merged_at",
          "minimized",
          "in_reply_to_id",
          "path",
          "line",
        ]) {
          if (r[k] !== undefined && r[k] !== null && r[k] !== "") out[k] = r[k];
        }
        return out;
      };
      docs.push({
        id,
        kind,
        title,
        text: row.body ?? "",
        url: row.html_url,
        date: row.created_at,
        author: row.user?.login,
        state: row.state,
        labels: row.labels?.map((x: Row) => x.name),
        metadata: compactGh(row),
      });
      if (row.comments)
        tasks.push({
          type: "comments",
          url: `${row.comments_url}?per_page=100&page=1`,
          data: { parent: id, kind, parentTitle: title },
        });
      if (row.pull_request)
        tasks.push({ type: "pull", url: row.pull_request.url, data: { id, parentTitle: title } });
    } else if (task.type === "comments") {
      const sub = String(task.data!.sub ?? "comments");
      const parentTitle = typeof task.data!.parentTitle === "string" ? task.data!.parentTitle : "";
      const commentMeta: Record<string, any> = {};
      for (const k of ["author_association", "minimized", "in_reply_to_id", "path", "line"]) {
        if (row[k] !== undefined && row[k] !== null && row[k] !== "") commentMeta[k] = row[k];
      }
      docs.push({
        id: `${task.data!.parent}/${sub}/${row.id}`,
        kind: String(task.data!.kind),
        title: parentTitle
          ? `${sub === "reviews" ? "Review" : "Comment"} on ${task.data!.parent}: ${parentTitle}`
          : `${sub === "reviews" ? "Review" : "Comment"} on ${task.data!.parent}`,
        text: row.body || (row.state ? `[${row.state}]` : ""),
        url: row.html_url,
        date: row.submitted_at ?? row.created_at,
        author: row.user?.login,
        thread: String(task.data!.parent),
        metadata: commentMeta,
      });
    } else if (task.type === "pull") {
      const parentTitle =
        typeof task.data!.parentTitle === "string" ? task.data!.parentTitle : title;
      const pullMeta: Record<string, any> = {};
      for (const k of [
        "number",
        "author_association",
        "draft",
        "merged",
        "merged_at",
        "commits",
        "additions",
        "deletions",
        "changed_files",
      ]) {
        if (row[k] !== undefined && row[k] !== null && row[k] !== "") pullMeta[k] = row[k];
      }
      docs.push({
        id: `${task.data!.id}/details`,
        kind: "pulls",
        title,
        text: row.body ?? "",
        url: row.html_url,
        date: row.updated_at,
        author: row.user?.login,
        state: row.state,
        metadata: pullMeta,
      });
      tasks.push({
        type: "comments",
        url: `${row.url}/reviews?per_page=100&page=1`,
        data: { parent: task.data!.id, kind: "pulls", sub: "reviews", parentTitle },
      });
      if (row.review_comments !== 0) {
        tasks.push({
          type: "comments",
          url: `${row.url}/comments?per_page=100&page=1`,
          data: {
            parent: task.data!.id,
            kind: "pulls",
            sub: "review-comments",
            parentTitle,
          },
        });
      }
    } else if (task.type === "rfc") {
      const url = `https://www.rfc-editor.org/rfc/rfc${task.data!.rfc}.txt`;
      tasks.push({
        type: "text",
        url,
        data: {
          id: `rfcs/rfc${task.data!.rfc}`,
          kind: "rfcs",
          title,
          url,
          state: row.current_status,
          metadata: row,
        },
      });
    } else {
      docs.push({
        id: `${task.type}/${row.id}`,
        kind: task.type,
        title,
        text: JSON.stringify(row),
        url: row.resource_uri ? new URL(row.resource_uri, DT).href : task.url,
        date: row.time ?? row.date,
        metadata: row,
      });
    }
  }
  if (page.next)
    tasks.push({
      ...task,
      url: new URL(page.next, task.url).href,
      ...(task.type === "resources" ? { data: { ...task.data, foundGithub } } : {}),
    });
  // Fallback when a group has no GitHub org/repo listed in Datatracker groupextresource.
  if (
    task.type === "resources" &&
    !page.next &&
    !foundGithub &&
    typeof task.data?.group === "string"
  ) {
    const g = task.data.group;
    for (const org of [`ietf-wg-${g}`, g])
      tasks.push({
        type: "github-org",
        url: `https://api.github.com/orgs/${org}/repos?per_page=100&type=public&page=1`,
        data: { org, optional: true },
      });
  }
  // GitHub pages have no JSON next pointer; a full page needs one more request.
  if (new URL(task.url).hostname === "api.github.com" && page.rows.length === 100) {
    const next = new URL(task.url);
    next.searchParams.set("page", String(Number(next.searchParams.get("page") ?? "1") + 1));
    tasks.push({ ...task, url: next.href });
  }
  return { docs, tasks };
}
