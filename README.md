# ietf-mcp-worker

Shared IETF research MCP server for Cloudflare Workers (TypeScript +
Durable Objects SQLite + QuickJS sandbox). Public readers share corpora,
upstream fetches, refresh jobs, and embeddings.

Based on [mnot/ietf-llm](https://github.com/mnot/ietf-llm) (`10465d5f`) and its
[code-mode proposal](https://github.com/mnot/ietf-llm/pull/356); see
[docs/coverage.md](docs/coverage.md) for scope and differences.

## Endpoints

- **`/mcp`** — Hybrid MCP: 19 core direct tools (edge-cached, covering corpora,
  search, grep, digests, drafts, RFCs, groups, agendas, comments, and norms) plus
  `search` and `execute` (QuickJS WASM sandbox calling `ietf.call(op, args)` for
  multi-step joins, loops, and specialized tools such as `summarize` and
  `list_topics`).
- **`/admin/*`** — Operator Worker (`ietf-mcp-admin`) protected by Cloudflare
  Access (`ctx.access.getIdentity()`, optionally pinned via `OPERATOR_EMAIL` and
  `CF_ACCESS_AUD`) for dashboard metrics, manual full gathers, `stop_gather`, and
  indexing.

Connect any Streamable HTTP MCP client (CORS is enabled) to
`https://ietf-mcp.thibmeu.com/mcp` (or `http://localhost:8787/mcp` locally).

## Connect

**Web apps (remote MCP connector, no auth):**

- **ChatGPT:** Enable Developer Mode and add `https://ietf-mcp.thibmeu.com/mcp`
  as a custom MCP server ([OpenAI guide](https://help.openai.com/en/articles/12584461-connecting-custom-mcp-servers-in-chatgpt)).
- **Claude (web & Desktop):** Open **Customize / Settings → Connectors → Add
  custom connector** and enter `https://ietf-mcp.thibmeu.com/mcp`
  ([Anthropic guide](https://support.claude.com/en/articles/11175166-get-started-with-custom-connectors-using-remote-mcp)).

**Local CLI & coding agents:**

| Client          | Command                                                                 | Docs                                                                                       |
| --------------- | ----------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| **Claude Code** | `claude mcp add --transport http ietf https://ietf-mcp.thibmeu.com/mcp` | [Claude Code MCP](https://code.claude.com/docs/en/mcp)                                     |
| **Codex**       | `codex mcp add ietf --url https://ietf-mcp.thibmeu.com/mcp`             | [Codex MCP](https://developers.openai.com/codex/mcp)                                       |
| **OpenCode**    | `opencode mcp add ietf --global --url https://ietf-mcp.thibmeu.com/mcp` | [OpenCode MCP](https://opencode.ai/docs/mcp-servers/)                                      |
| **Pi**          | `pi mcp add ietf --url https://ietf-mcp.thibmeu.com/mcp`                | [Pi MCP](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/mcp.md) |
| **Antigravity** | `agy mcp add ietf https://ietf-mcp.thibmeu.com/mcp`                     | [Antigravity MCP](https://antigravity.google/docs/mcp/)                                    |

## Run locally & CLI

Requires Node 24+.

```sh
npm ci
npm run dev
```

```sh
export IETF_MCP_URL=https://ietf-mcp.thibmeu.com/mcp
node scripts/client.ts status httpbis
node scripts/client.ts search httpbis 'cache invalidation'
node scripts/client.ts call meeting_agenda '{"meeting":"124","groups":["httpbis","tls"]}'
node scripts/client.ts install-skills .agents/skills
node scripts/client.ts stdio
node scripts/client.ts export httpbis ./httpbis-export
```

For operator mutations, set
`CF_ACCESS_JWT=$(cloudflared access token -app=https://ietf-mcp.thibmeu.com/admin/gather)`.

## Data model

- **Public gathers & hourly deltas:** Anyone can bootstrap a missing chartered
  IETF/IRTF group or public IETF mailing list (e.g. `ai-in-standards`,
  `ietf-announce`, `architecture-discuss`) with `start_gather` (verified against
  Datatracker and Mailarchive, new corpora bounded by `DAILY_GATHERS`). Existing
  corpora allow incremental delta refreshes at most once per hour (IMAP UID
  cursor, GitHub `since`, Datatracker `time__gte`), while weekly full rebuilds
  refresh people and topic clusters and prune deletions. Covered groups bootstrap
  from the [ietf-llm seed store](https://seed-store.mnot.net/v11/index.json) via
  a single SHA-256-verified download, stage a pre-publish IMAP mail delta, and
  publish atomically.
- **Cold & scheduled refreshes:** Derive `people` (Datatracker IDs + multi-word
  names) and `topics` (k-means over Workers AI embeddings), preserving the last
  good snapshot on failure.
- **Live lookups:** `meeting_agenda`, `meeting_schedule`, `draft_status`,
  `draft_authors`, `review_record`, `get_group_info`, `list_milestones`,
  `group_timeline`, `get_rfc_info` (with rfc.fyi reference graph), and `get_draft`
  live fallback — all coalesced and cached in `SharedFetch`.
- **Skills:** The four vendored IETF skills are exposed as MCP resources,
  prompts, and `read_skill` (see [skills/VENDORED.md](skills/VENDORED.md)).

## Deploy

```sh
npm run check
npx wrangler login
npm run deploy
```

- Protect `/admin/*` with a Cloudflare Access policy.
- Optional secret: `GITHUB_TOKEN` (higher GitHub rate limits).
- Optional semantic search: create the 384-dim cosine Vectorize index
  (`ietf-mcp-vectors`) and its three non-retroactive metadata indexes before
  any upsert, bind `VECTORS`, and set `"EMBEDDINGS": "on"` in `wrangler.jsonc`:
  ```sh
  npx wrangler vectorize create ietf-mcp-vectors --dimensions=384 --metric=cosine
  npx wrangler vectorize create-metadata-index ietf-mcp-vectors --property-name=document --type=string
  npx wrangler vectorize create-metadata-index ietf-mcp-vectors --property-name=kind --type=string
  npx wrangler vectorize create-metadata-index ietf-mcp-vectors --property-name=date --type=number
  ```
  Without it, search explicitly reports lexical ranking.
- Free temporary preview (no Worker Loader or cron): `npm run deploy:temporary`.

## Bounds & docs

- **Quotas:** 120 req/min/IP (public), `DAILY_GATHERS=20` (new corpora),
  1 refresh/hour per existing corpus, `DAILY_SUMMARIES=200`.
- **Sandbox (`execute`):** QuickJS WASM (16 MB heap, 10 s deadline, 40 host
  calls, no network, 16k code chars, 64k output chars).
- **Upstream & storage:** 2 concurrent fetches/origin with conditional GET and
  `Retry-After` backoff; 8 MiB fetched body, 300 PDF pages, 1.9 MB row cap,
  100,000 pagination offset cap.

More detail: [architecture](docs/architecture.md) · [costs](docs/costs.md) ·
[coverage](docs/coverage.md) · [validation](docs/validation.md) ·
[report an issue](https://github.com/thibmeu/ietf-mcp-worker/issues/new/choose).

## License

MIT license. Vendored skill text is CC-BY-4.0
([skills/VENDORED.md](skills/VENDORED.md)).
