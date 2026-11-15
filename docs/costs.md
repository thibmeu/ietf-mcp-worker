# Cloudflare cost estimate

Rates checked 2026-11-14, USD, excluding tax and the caller's LLM subscription/API
bill. These are estimates from documented meters, not a measured production bill.
Account-wide included allowances may already be consumed by other services.

## Free preview

The temporary preview omits Worker Loader, AI and Vectorize, and uses direct
MCP tools. It requires no paid-plan upgrade and expires after 60 minutes unless
claimed. It is a validation environment, not a durable free production service.
A permanent Free deployment of direct tools is subject to the account's Workers
and Durable Object limits; native code mode requires Paid.

## The large variable: code execution

[Dynamic Workers pricing](https://developers.cloudflare.com/dynamic-workers/pricing/)
includes 1,000 unique creations/month, then **$0.002 per creation per day**.
Cloudflare's current `DynamicWorkerExecutor` calls `LOADER.load()` for each
execution. The pricing documentation counts that as a creation per invocation.
The server deliberately keeps isolated executions; it does not share mutable
generated-code globals between users.

|           Monthly executions | Creation charge | With $5 Workers plan, before other overages |
| ---------------------------: | --------------: | ------------------------------------------: |
|                        1,000 |              $0 |                                          $5 |
| 3,000 (default cap, 30 days) |              $4 |                                          $9 |
|                       10,000 |             $18 |                                         $23 |
|                       30,000 |             $58 |                                         $63 |
|                      100,000 |            $198 |                                        $203 |
|                    1,000,000 |          $1,998 |                                      $2,003 |

The default global cap is 100/day, or at most 3,100 executions in a 31-day month:
$4.20 in creation charges if all 1,000 included creations remain available.
This cap applies to all users together. Direct tools on `/mcp/classic` incur no
Dynamic Worker creation charge. `search` discovery also uses no sandbox.

Code mode can still reduce total cost by removing intermediate results and tool
definitions from an expensive caller model's context. It does **not** inherently
reduce Cloudflare infrastructure cost. For example, avoiding 2,000 input tokens
at $3/million saves $0.006, which exceeds a $0.002 execution charge; avoiding
the same tokens at $0.10/million saves only $0.0002. Measure actual client usage.

## Other meters

- [Workers](https://developers.cloudflare.com/workers/platform/pricing/): $5/month
  minimum, 10M requests and 30M CPU-ms included; overages $0.30/M requests and
  $0.02/M CPU-ms. Dynamic Worker requests/CPU share these allowances. Egress is
  not charged by Workers.
- [Durable Objects](https://developers.cloudflare.com/durable-objects/platform/pricing/):
  1M requests and 400k GB-seconds/month included; overages $0.15/M requests and
  $12.50/M GB-seconds. Documented compute overages round up to billable units.
  SQLite includes 25B rows read, 50M rows written and 5 GB-month; beyond that,
  $0.001/M reads, $1/M writes and $0.20/GB-month. Index maintenance contributes
  writes. Staging temporarily increases storage. Idle eligible objects hibernate.
- [Vectorize](https://developers.cloudflare.com/vectorize/platform/pricing/):
  50M queried dimensions/month and 10M stored dimensions included on Paid;
  $0.01/M queried dimensions and $0.05/100M stored dimensions beyond that.
  Use Cloudflare's formula `(stored vectors + queries) * dimensions` for the
  queried-dimension estimate; it is not every vector scanned per query.
- [BGE-small](https://developers.cloudflare.com/workers-ai/models/bge-small-en-v1.5/):
  384 dimensions, $0.0202/M input tokens on its model page. The aggregate pricing
  page rounds this to $0.020/M. At 25M newly embedded tokens, the gross estimate
  is about $0.505 before the daily free neuron allocation. Reused embeddings
  avoid that work. Topic clustering embeds one text of up to 2,000 characters
  per thread or issue on each full gather; unchanged texts hit the cache.
- [GLM-4.7-Flash](https://developers.cloudflare.com/workers-ai/models/glm-4.7-flash/)
  runs only when `summarize` is called, and only on a cache miss, within
  `DAILY_SUMMARIES` (default 200). Each call sends at most 60,000 characters
  and asks for up to 800 output tokens.

Example: 100k stored vectors and 100k monthly semantic queries use 76.8M queried
dimensions and 38.4M stored dimensions: about $0.268 + $0.0142 = **$0.2822/month**
after those included allowances. A 2GB SQL corpus and moderate request volume
usually remain inside the relevant Paid allowances. Embedding cache and FTS
storage must be included in the measured total, not just original source bytes.

`node scripts/cost.ts 3000` evaluates the documented formula with editable
assumptions. The AI line is deliberately gross before free neuron credits.
CPU, active DO duration, API page counts, corpus size and SQL index-write
amplification need production measurement. Do not budget only from MCP calls:
one execution may make up to 40 host operations.

## Cut costs in this order

1. Keep the global execution cap and public rate limit. Choose a monthly budget
   and derive the daily cap before making the service widely available.
2. Use code mode for joins/batches that save model round trips; use direct tools
   for single cheap reads. Keep output small and request `chars: 0` for counts
   and grouping. Use `count` rather than downloading bodies.
3. Gather each effort once. Keep the date window narrow and refresh only active
   corpora at sensible intervals. Explicit `refreshHours` avoids idle refreshes.
4. Keep lexical search available; enable semantic indexing only for corpora that
   need it. The small 384-dimensional model reduces storage/query dimensions.
5. Preserve shared caches and hashes across deployments. Rebuilding everything
   needlessly costs upstream traffic, SQL writes and embedding calls.
6. Retain low log sampling. Inspect Cloudflare usage and set account spending
   limits; those limits can pause unrelated applications on the same account.
7. If creation fees dominate at sustained volume, benchmark a bounded WASM
   JavaScript interpreter against Dynamic Workers. It could avoid per-creation
   fees, but requires its own CPU/memory/security validation. It is not shipped
   as an untested replacement in this implementation.

Reusing `LOADER.get()` IDs only helps when both ID and code are unchanged during
the day. Most model-generated programs differ, and reusing execution isolates
requires careful treatment of globals and user state. Do not assume it eliminates
the fee for arbitrary generated code.
