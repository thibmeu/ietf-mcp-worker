# Validation record

Validated on 2026-11-14 with Node 24 and Wrangler 4.162.0.

- `npm run check`: formatting, strict TypeScript, 16 tests in Cloudflare's local
  runtime, and production bundle dry run. Bundle approximately 1.56 MiB gzip.
- Runtime tests cover shared HTTP and embedding deduplication, SQLite/FTS
  ingestion, pagination, PDF extraction, cancellation, failed-refresh snapshot
  preservation, atomic execution quotas, public access boundaries, skill
  resources, real Dynamic Worker execution and blocked sandbox networking.
- Temporary Cloudflare deployment: direct MCP tools connected using the official
  SDK. Gathered RFC 9111 from RFC Editor, waited for publication, searched its
  text, and retrieved an outline containing 66 headings. No fixtures were used
  in this deployed smoke test.
- Anonymous `get_group_info` retrieved HTTPBIS metadata from live Datatracker
  through the shared service.
- The local development server connected successfully, but its live outbound
  fetch failed with `Network connection lost` in this managed environment.
  Controlled local-runtime tests and the deployed live smoke passed.
- Cloudflare rejected Worker Loader on the temporary account with error 10195
  (paid plan required). Native code mode was tested locally; the temporary
  deployment uses the explicit direct-tools preview configuration.

Run the deployed smoke test with `IETF_MCP_URL` set to its `/mcp` endpoint and
`CF_ACCESS_JWT` (or `CF_ACCESS_CLIENT_ID` + `CF_ACCESS_CLIENT_SECRET`) for
Cloudflare Access operator auth. Without Access credentials it only checks reads
against the already published `http-caching` corpus. It detects whether code
mode is available and reports that separately.

Not measured or validated live: full-group/series ingestion scale, the IMAP
server, Workers AI inference, Vectorize consistency, production load, or actual
billing. See [coverage](coverage.md) for functional differences; these checks do
not establish full upstream parity.
