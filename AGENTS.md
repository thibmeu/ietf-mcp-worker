# Working rules

Use Ponytail: solve the whole task with the least necessary code. Prefer platform
features and existing dependencies. No badges. Validate trust boundaries, preserve
old snapshots on failed refresh, and test non-trivial logic.

Verify Cloudflare runtime limits (Workers AI, Vectorize, Durable Objects, SQLite)
against live docs before designing around them. Never mutate external indexes from
uncommitted staging data; index published snapshots post-publish so failed refreshes
leave old state intact, and ensure cleanup sweeps cannot orphan records across
format changes.

Keep read paths read-only and lean: batch DO RPCs instead of N+1 loops, avoid
routing uncacheable per-user queries through singleton DOs, keep outputs compact
under the 24 KB cap, edge-cache clean read responses in `caches.default` (skipping
errors and degraded/partial results), and report degraded or partial state
explicitly (`mode`/`reason`) instead of silent empty results.

Keep Observatory-grade security headers on all routes (no `'unsafe-inline'` in
CSP; serve homepage CSS from `/style.css`). Skills under `skills/` are vendored
unchanged (attribution in `skills/VENDORED.md`); put server-owned participation
and authoring guidance in `src/domain.ts`, not `skills/`.

Run `npm run check` before committing; use `npm run bench` to compare live/local
latency against `ietf-llm-mcp`. Never put credentials or claim links in Git.
