# Feature coverage and differences

The behavioral reference is upstream commit
`63b61f4f289db7b53201d9153760924a04890114` and PR #356. The implementation changes
response formats to structured, bounded records. It is not a claim that every
upstream CLI flag, heuristic, or integration has identical behavior.

| Area             | Implemented behavior                                                                                                                                                              |
| ---------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| MCP              | Streamable HTTP, default search/execute, direct tools endpoint, stdio bridge, resources and prompts                                                                               |
| Skills           | All four upstream skills and references, norms tools, local installation                                                                                                          |
| Shared service   | Public rate-limited reads; operator-only shared gathering; global execution quota                                                                                                 |
| Corpora          | Group, explicit lists/drafts/repos/RFCs, custom names, group and RFC series mirrors                                                                                               |
| Gather lifecycle | Persistent paginated tasks, duplicate-job joining, cancellation, atomic publication, scheduled refresh                                                                            |
| Sources          | Datatracker group/charter/drafts/revisions, meetings/materials/PDF text, polls, attendance/person records, transcripts, GitHub issues/comments/PR details/reviews, anonymous IMAP |
| Discovery        | Corpus overview, source coverage, group search, cross-corpus routing                                                                                                              |
| Retrieval        | Structured filtered pages, counts, FTS, optional semantic passages/related search, exact substring search with denominator, bounded verbatim reads                                |
| Context          | Draft/RFC outlines and sections, explicit reply parents, citations, source metadata, live draft/review/meeting/group records                                                      |
| Export           | CLI Markdown export with citation manifest, manual NotebookLM upload                                                                                                              |
| Models           | Shared Workers AI embedding cache; optional Vectorize; lexical fallback is explicit                                                                                               |

## Deliberate differences

- Public exact matching is literal and case-insensitive; arbitrary regex scanning
  is not exposed. Negative claims remain bounded to the gathered snapshot.
- Position analysis returns source messages and explicit cautions; it does not
  manufacture consensus tallies. People are preserved by source identity rather
  than automatically merged across email addresses and GitHub accounts.
- Live results expose pagination. They do not silently claim to cover more than
  the returned page. Source reads use structured APIs where available.
- The hosted client does not write private per-user data. All gathered records
  are public and shared. Operator credentials stay outside code-mode execution.
- The first gather is cold. The Python seed-store archive/index format is not
  imported. Repeated source reads are shared and conditional; mail-window scans
  currently reuse whole cached batches rather than a permanent IMAP UID mirror.

## Not implemented as upstream equivalents

The following are explicit gaps, not completed parity: NotebookLM Enterprise
OAuth/upload, upstream topic clustering and generated summaries, automatic
cross-source person identity reconciliation, author/new-draft generative corpus
presets, Python seed-snapshot import, upstream shell completion, and an exact
replica of upstream's hand-crafted digest formatting and every filter/flag.
The RFC reference graph is the RFC Editor JSON metadata available through
`get_rfc_info`; the upstream's full derived citation graph is not reconstructed.

PDFs containing only images need OCR; local text extraction cannot recover
unencoded text. Source limits are explicit and fail the gather. GitHub tree
truncation is also an error, so a larger transcript repository may need a paged
tree walker. Broad corpora need capacity testing against per-object SQLite limits.

The test suite verifies local runtime behavior and controlled source fixtures.
Production-scale corpus ingestion, live Workers AI accuracy, Vectorize
consistency under load, and IMAP behavior against the live server are separate
validation tasks. Do not describe this as a fully parity-verified upstream port.
