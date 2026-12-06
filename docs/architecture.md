# Architecture

The read path is a stateless Worker. It authenticates operators, applies public
rate limits, then constructs an MCP server for the request. The default server
advertises `search` and `execute`, plus resources and prompts. Classic mode
also advertises individual operations. Public callers can start a gather, but
not cancel one or set refresh schedules, and cannot change an operator-registered
corpus's sources. That authorization is enforced by the host dispatch table,
including calls from generated code.

## Shared state

Each corpus maps to one SQLite Durable Object. Corpus identity is independent
of the requesting user. A gather persists its task queue and staging generation.
Alarms advance the queue, including API pagination and source discovery. Duplicate
task payloads are retained as completed entries so they are not downloaded and
parsed repeatedly during a gather. One writer semaphore serializes starts and
alarm work; cancellation can invalidate a running job before publication.

Readers query the active generation. Publication is a SQLite transaction that
changes the active pointer and removes obsolete document/FTS rows. Failed or
cancelled gathers do not change that pointer. A first gather has no readable
snapshot until publication. Exact scans check that their count and page came
from the same generation; clients must likewise inspect returned versions when
combining multiple calls over time.

Each upstream origin maps to one `SharedFetch` object behind Cloudflare's edge
cache (`caches.default`). Hot public reads hit the local PoP cache without a
Durable Object hop; misses coalesce in `SharedFetch`, where a two-permit Effect
semaphore caps origin concurrency per attempt. Requests use canonical URLs,
allowlisted HTTPS origins, manual validated redirects, conditional validators,
body limits, retry deadlines, and a shared upstream cooldown (including GitHub
`403` rate-limit resets). Text bodies are split into SQLite cache rows to stay
under the platform row-size limit, and expired rows are indexed for cleanup.

Mail uses anonymous TLS IMAP, read-only mailbox selection and bounded UID
batches. MIME parsing retains sender, message ID, references and reply parent.
Batch results are shared across corpora for fifteen minutes. UIDVALIDITY changes
within a gather fail it. The implementation re-enumerates the configured window
on refresh; it does not yet maintain a permanent per-message IMAP mirror.

Embedding inputs are deduplicated across requests and corpora by model + text
hash. Batches contain at most 32 texts. Stable document hashes skip unchanged
Vectorize upserts. Obsolete vectors are removed by maintenance alarms after
publication. A vector query must resolve its document and content hash against
the active SQL snapshot. This protects against Vectorize's eventual consistency;
it does not make fresh semantic results immediately complete.

## Seeds and derived records

A bare group gather (or `groups` via `_groups`) with no published snapshot
first checks the ietf-llm seed store (schema v11). The bundle is a gzipped tar
of up to ~120 MB, so a pass streams it, skips entries already imported, and
stops after 16 MB of text. The next alarm starts a fresh stream. The SHA-256
from the manifest is checked on the pass that reaches the end. A mismatch fails
the job before publication and removes staging rows. The seed's files map to
the same record kinds as a cold gather. Once verified, the seeded snapshot
publishes cleanly; subsequent refreshes run a full cold gather.

After the sources are drained, a full gather runs two derived phases before
publication. People: each mail address is looked up with Datatracker's
`person/email`, and GitHub logins with its `github_username` resources. Aliases
that share a person id are merged, and so are mail aliases with identical
multi-word display names. Topics, when Workers AI is bound:
one embedding per mail thread or top-level issue/PR (deduplicated through the
shared embedding cache), then deterministic spherical k-means with
k = sqrt(n/2), capped at 40. Clusters are labelled with smoothed TF-IDF title
terms.

## Execution and budgets

The native Code Mode executor runs untrusted JavaScript in a separate Dynamic
Worker. It receives only a host `ietf.call` dispatcher. It has no environment
secrets or network access. The loader applies CPU/subrequest limits, and the
executor enforces an async timeout and closes its host-call gate on completion.
An atomic coordinator reserves each execution against a UTC daily budget before
the sandbox is created. This bounds creation charges even if clients change IPs.

Public gathers and summaries use the same atomic coordinator, under the `gather`
and `summary` budgets. Summaries are cached in the corpus object, keyed by
model and transcript hash, so repeated requests cost nothing. Regex search uses
RE2 (linear time), so a hostile pattern cannot backtrack. Each call scans up to
8 MB of text (1.5 s) per page until `limit` matching records are found.

The HTTP limiter is per IP and regional, not globally exact. Read operations
are bounded but broad substring searches still scan corpus text. Do not treat
the default budget as a hard cap on the whole Cloudflare invoice: storage,
classic reads, scheduled gathering and optional AI have separate meters.

## Operations

`/health` checks that the Worker is serving, not that a corpus is populated.
`gather_status` reports the shared job, queue length, publication, and error.
Jobs fail closed on missing source data. Re-run gathering after resolving the
source failure. Public search must distinguish an unavailable source from an
empty result, and lexical fallback from semantic retrieval.

Hourly cron checks only corpora with an explicit `refreshHours` value. The
default is no automatic gathering. A failed refresh is retried at the configured
interval, not continuously. Live Datatracker reads share a five-minute cache.

SQLite is limited per object, so one very large corpus must be partitioned into
several named corpora. There is no cross-corpus SQL transaction. Code mode joins
bounded pages across corpora and reports their independent snapshot identities.
