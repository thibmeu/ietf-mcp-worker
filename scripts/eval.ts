#!/usr/bin/env node
/**
 * Repeatable golden quality & contract evaluation against a live or local MCP endpoint.
 * Usage: npm run eval [-- --url https://ietf-mcp.thibmeu.com/mcp]
 */
export {};
const argv = process.argv.slice(2);
const flag = (name: string) => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
};
const endpoint = flag("--url") ?? process.env.IETF_MCP_URL ?? "https://ietf-mcp.thibmeu.com/mcp";

async function callTool(name: string, args: Record<string, unknown>) {
  const t0 = Date.now();
  const res = await fetch(endpoint, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: args },
    }),
  });
  const text = await res.text();
  const ms = Date.now() - t0;
  const line = text.startsWith("event:")
    ? (text
        .split("\n")
        .find((l) => l.startsWith("data:"))
        ?.slice(5) ?? text)
    : text;
  const parsed = JSON.parse(line) as {
    error?: { message?: string };
    result?: { isError?: boolean; content?: { text: string }[] };
  };
  if (parsed.error) throw new Error(parsed.error.message ?? JSON.stringify(parsed.error));
  const raw = parsed.result?.content?.[0]?.text ?? "";
  if (parsed.result?.isError) throw new Error(raw);
  return { ms, data: JSON.parse(raw) as Record<string, any> };
}

type Check = {
  name: string;
  run: () => Promise<{ detail: string; age?: string }>;
};

const ageStr = (d: Record<string, any>) =>
  typeof d.ageDays === "number" ? `${d.ageDays}d` : d.published ? d.published.slice(0, 10) : "—";

const checks: Check[] = [
  {
    name: "RFC 9458 §1 read + snapshot date",
    run: async () => {
      const { data } = await callTool("read_file_section", {
        corpus: "rfcs",
        id: "rfcs/rfc9458",
        section: "1",
      });
      if (!String(data.text ?? "").includes("Oblivious HTTP"))
        throw new Error("Missing RFC 9458 §1 body");
      if (!data.published) throw new Error("Missing published snapshot date");
      return { detail: `lines ${data.start}-${data.end}`, age: ageStr(data) };
    },
  },
  {
    name: "draft_status resolves states + RFC 9458",
    run: async () => {
      const { data } = await callTool("draft_status", { name: "draft-ietf-ohai-ohttp" });
      const item = data.items?.[0];
      if (item?.rev !== "10") throw new Error(`Expected rev 10, got ${item?.rev}`);
      if (!String(item?.status ?? "").includes("RFC"))
        throw new Error(`Expected resolved RFC status, got ${JSON.stringify(item?.status)}`);
      if (item?.rfc !== 9458) throw new Error(`Expected rfc 9458, got ${item?.rfc}`);
      return { detail: `rev=${item.rev} status=${item.status} rfc=${item.rfc}` };
    },
  },
  {
    name: "httpbis #2501 + repo shorthand (seed/live)",
    run: async () => {
      const { data } = await callTool("read_file_section", {
        corpus: "httpbis",
        id: "#2501",
        repo: "httpwg/http-extensions",
      });
      if (!String(data.id ?? "").endsWith("/2501")) throw new Error(`Unexpected id ${data.id}`);
      return { detail: data.id, age: ageStr(data) };
    },
  },
  {
    name: "httpbis upload-offset search ranks resumable-upload-15",
    run: async () => {
      const { data } = await callTool("search_corpus", {
        corpus: "httpbis",
        query: "How does a client find the offset at which to resume an interrupted upload?",
        limit: 5,
      });
      if (data.mode !== "semantic")
        throw new Error(`Expected semantic, got ${data.mode} (${data.reason})`);
      const ids: string[] = (data.items ?? []).map((x: any) => x.id);
      if (!ids.some((id) => id.includes("resumable-upload-15")))
        throw new Error(`resumable-upload-15 missing from top 5: ${ids.join(", ")}`);
      return {
        detail: `rank #${ids.findIndex((id) => id.includes("resumable-upload-15")) + 1} (${data.mode})`,
        age: ageStr(data),
      };
    },
  },
  {
    name: "webbotauth grep role=Chair kind=issues",
    run: async () => {
      const { data } = await callTool("grep_corpus", {
        corpus: "webbotauth",
        pattern: "boolean",
        regex: true,
        role: "Chair",
        kind: "issues",
      });
      const first = data.items?.[0];
      if (!data.matches || !first?.roles?.includes("Chair"))
        throw new Error(`Expected Chair match with roles, got ${JSON.stringify(first)}`);
      return { detail: `matches=${data.matches} author=${first.author}`, age: ageStr(data) };
    },
  },
  {
    name: "webbotauth search role=Chair kind=issues (semantic)",
    run: async () => {
      const { data } = await callTool("search_corpus", {
        corpus: "webbotauth",
        query: "consensus boolean",
        role: "Chair",
        kind: "issues",
      });
      if (data.mode !== "semantic")
        throw new Error(`Expected semantic, got ${data.mode} (${data.reason})`);
      if (!data.items?.some((x: any) => x.id.includes("/144/")))
        throw new Error("Expected chair comment on #144");
      return { detail: `${data.items.length} hits (${data.mode})`, age: ageStr(data) };
    },
  },
  {
    name: "GitHub comment metadata stays compact",
    run: async () => {
      const { data } = await callTool("read_file_section", {
        corpus: "webbotauth",
        id: "issues/webbotauth/draft-ietf-webbotauth-httpsig-protocol/144/comments/6965607466",
      });
      const len = JSON.stringify(data.metadata ?? {}).length;
      if (len > 400 || data.metadata?.user || data.metadata?.reactions)
        throw new Error(`Bloated metadata (${len} chars)`);
      return { detail: `${len}B metadata`, age: ageStr(data) };
    },
  },
  {
    name: "webbotauth drafts digest hides old revisions by default",
    run: async () => {
      const [latest, all] = await Promise.all([
        callTool("read_digest", { corpus: "webbotauth", kind: "drafts", limit: 60 }),
        callTool("read_digest", {
          corpus: "webbotauth",
          kind: "drafts",
          limit: 60,
          include_old_revisions: true,
        }),
      ]);
      const nLatest = latest.data.items?.length ?? 0;
      const nAll = all.data.items?.length ?? 0;
      if (nLatest === 0 || nLatest >= nAll)
        throw new Error(`Expected latest (${nLatest}) < all (${nAll})`);
      return { detail: `${nLatest} latest vs ${nAll} total`, age: ageStr(latest.data) };
    },
  },
  {
    name: "cross-corpus search_corpus merges with corpus tags",
    run: async () => {
      const { data } = await callTool("search_corpus", {
        corpora: ["webbotauth", "httpbis"],
        query: "Signature-Agent",
        limit: 5,
      });
      const corpora = new Set((data.items ?? []).map((x: any) => x.corpus));
      if (!corpora.has("webbotauth") || !corpora.has("httpbis"))
        throw new Error(`Expected both corpora, got ${[...corpora].join(",")}`);
      return { detail: `${data.items.length} merged (${data.mode})` };
    },
  },
  {
    name: "which_corpus semantic routes bots -> webbotauth #1",
    run: async () => {
      const { data } = await callTool("execute", {
        code: `async () => await ietf.call("which_corpus", { query: "HTTP message signatures for bots" })`,
      });
      if (data.mode !== "semantic")
        throw new Error(`Expected semantic, got ${data.mode} (${data.reason})`);
      if (data.results?.[0]?.corpus !== "webbotauth")
        throw new Error(`Expected webbotauth #1, got ${data.results?.[0]?.corpus}`);
      return { detail: `#1 ${data.results[0].corpus} (${data.results[0].topScore})` };
    },
  },
  {
    name: "overview(webbotauth) resolves AD name (Mike Bishop)",
    run: async () => {
      const { data } = await callTool("overview", { corpus: "webbotauth" });
      const ad = (data.leadership ?? []).find((l: any) => l.role === "Area Director");
      if (!ad || ad.name.includes("@"))
        throw new Error(`Expected resolved AD name, got ${JSON.stringify(ad)}`);
      return { detail: `AD=${ad.name}`, age: ageStr(data) };
    },
  },
  {
    name: "get_group_info resolves charterUrl, state, chairs, and AD",
    run: async () => {
      const { data } = await callTool("get_group_info", { group: "webbotauth" });
      const g = data.items?.[0];
      if (!g?.charterUrl || g.state !== "active" || !g.ad?.name)
        throw new Error(`Unresolved group info: ${JSON.stringify(g).slice(0, 200)}`);
      return { detail: `state=${g.state} ad=${g.ad.name} chairs=${g.chairs?.length ?? 0}` };
    },
  },
  {
    name: "RFC 9421 (HTTP Message Signatures) readable via get_rfc_section",
    run: async () => {
      const { data } = await callTool("execute", {
        code: `async () => await ietf.call("get_rfc_section", { rfc: 9421, section: "1" })`,
      });
      if (!String(data.text ?? "").includes("HTTP"))
        throw new Error(`Missing RFC 9421 §1 text: ${JSON.stringify(data).slice(0, 150)}`);
      return {
        detail: `${data.live ? "live" : "snapshot"} lines ${data.start}-${data.end}`,
        age: ageStr(data),
      };
    },
  },
  {
    name: "search_rfcs ranks RFC 9421 #1 for exact title query (index + text)",
    run: async () => {
      const [idx, txt] = await Promise.all([
        callTool("search_rfcs", { query: "HTTP message signatures", mode: "index", limit: 5 }),
        callTool("search_rfcs", { query: "HTTP message signatures", mode: "text", limit: 5 }),
      ]);
      if (idx.data.items?.[0]?.rfc !== "RFC9421")
        throw new Error(`mode=index #1 was ${idx.data.items?.[0]?.rfc}`);
      if (txt.data.items?.[0]?.id !== "rfcs/rfc9421")
        throw new Error(`mode=text #1 was ${txt.data.items?.[0]?.id}`);
      const ind = txt.data.indexing;
      return {
        detail: `index=#1 RFC9421, text=#1 (${txt.data.mode}${ind ? ` ${ind.indexed}/${ind.eligible}` : ""})`,
        age: ageStr(idx.data),
      };
    },
  },
];

let failed = 0;
console.log(`Evaluating ${endpoint} (${checks.length} checks)\n`);
for (const c of checks) {
  const t0 = Date.now();
  try {
    const out = await c.run();
    const ms = Date.now() - t0;
    console.log(
      `PASS  ${String(ms).padStart(5)}ms  ${(out.age ?? "—").padEnd(4)}  ${c.name} — ${out.detail}`,
    );
  } catch (err) {
    failed++;
    const ms = Date.now() - t0;
    console.log(`FAIL  ${String(ms).padStart(5)}ms  —     ${c.name} — ${(err as Error).message}`);
  }
}
console.log(`\n${checks.length - failed}/${checks.length} passed`);
if (failed) process.exit(1);
