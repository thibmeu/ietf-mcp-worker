# Feature coverage and differences

The behavioral reference is upstream commit `10465d5f` and PR #356, with
vendored skills from `mnot/ietf-skill` `v0.6.1`. The implementation changes
response formats to structured, bounded records. It is not a claim that every
upstream CLI flag, heuristic, or integration has identical behavior.

| Area             | Implemented behavior                                                                                                                                                              |
| ---------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| MCP              | Streamable HTTP, default search/execute, direct tools endpoint, stdio bridge, resources and prompts                                                                               |
| Skills           | All four upstream skills and references, norms tools, local installation                                                                                                          |
| Shared service   | Public rate-limited reads and budgeted public gathering; operator-only cancellation, schedules and mirrors; global execution, gather and summary quotas                           |
| Corpora          | Group, explicit lists/drafts/repos/RFCs, custom names, group and RFC series mirrors                                                                                               |
| Gather lifecycle | Seed-store bootstrap (v11, checksum-verified), persistent paginated tasks, duplicate-job joining, cancellation, atomic publication, scheduled refresh                             |
| Sources          | Datatracker group/charter/drafts/revisions, meetings/materials/PDF text, polls, attendance/person records, transcripts, GitHub issues/comments/PR details/reviews, anonymous IMAP |
| Discovery        | Corpus overview, source coverage, group search, cross-corpus routing                                                                                                              |
| Retrieval        | Structured filtered pages, counts, FTS, optional semantic passages/related search, literal and RE2 regex search with denominator, bounded verbatim reads                          |
| Context          | Draft/RFC outlines and sections, explicit reply parents, citations, full RFC reference graph, people consolidation, topic clusters, cached summaries, live Datatracker records    |
| Export           | CLI Markdown export with citation manifest, manual NotebookLM upload                                                                                                              |
| Models           | Shared Workers AI embedding cache; optional Vectorize; lexical fallback is explicit                                                                                               |

## Deliberate differences

- Regex search uses RE2 syntax (no backreferences or lookaround) so a public
  pattern cannot backtrack. Negative claims remain bounded to the gathered snapshot.
- Position analysis returns source messages and explicit cautions; it does not
  manufacture consensus tallies. People merge aliases on Datatracker person ids
  (by email address and self-reported GitHub username), then on identical
  multi-word mail display names. Upstream's last-resort lookup of names through
  the GitHub users API is not used.
- Summaries are on demand and cached per content, not generated for every thread
  at gather time. Topic clusters need the Workers AI binding.
- Live results expose pagination. They do not silently claim to cover more than
  the returned page. Source reads use structured APIs where available.
- The hosted client does not write private per-user data. All gathered records
  are public and shared. Operator credentials stay outside code-mode execution.
- A covered group's first gather (and `groups` via `_groups`) imports the seed
  store's text files and topic map and publishes once SHA-256 verification
  passes. The seed's `embeddings.db` is skipped, because vectors are rebuilt
  with Workers AI. Seeded threads have no reply parents; subsequent full
  refreshes restore them. Repeated source reads use Cloudflare's edge cache in
  front of the shared conditional-GET Durable Object cache; mail-window scans
  strip list footers and short signatures while keeping inline replies.

## Not implemented as upstream equivalents

The following are explicit gaps, not completed parity: NotebookLM Enterprise
OAuth/upload, author/new-draft generative corpus presets, importing the seed's
precomputed vectors, upstream shell completion, and an exact replica of
upstream's hand-crafted digest formatting and every filter/flag. Topic clusters
and summaries are this service's own implementations. They are not
byte-compatible with upstream's.

The RFC reference graph is rfc.fyi's published `refs.json`, the same source
upstream mirrors.

PDFs containing only images need OCR; local text extraction cannot recover
unencoded text. Source limits are explicit and fail the gather. GitHub tree
truncation is also an error, so a larger transcript repository may need a paged
tree walker. Broad corpora need capacity testing against per-object SQLite limits.

The test suite verifies local runtime behavior and controlled source fixtures.
Production-scale corpus ingestion, live Workers AI accuracy, Vectorize
consistency under load, and IMAP behavior against the live server are separate
validation tasks, as is the CPU time of seed passes on the largest bundles
(httpbis is about 110 MB of text, imported in passes of 16 MB). Do not describe
this as a fully parity-verified upstream port.
