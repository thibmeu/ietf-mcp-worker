import type { Corpus } from "./corpus";
import type EvalWorker from "./eval-worker";
import type { SharedFetch } from "./fetch";
export interface Env {
  CORPUS: DurableObjectNamespace;
  UPSTREAM: DurableObjectNamespace;
  LOADER?: WorkerLoader;
  EVAL?: Service<EvalWorker>;
  RATE_LIMIT: RateLimit;
  AI?: Ai;
  VECTORS?: VectorizeIndex;
  CF_ACCESS_AUD?: string;
  CF_ACCESS_TEAM_DOMAIN?: string;
  OPERATOR_EMAIL?: string;
  CF_ACCOUNT_ID?: string;
  CF_API_TOKEN?: string;
  GITHUB_TOKEN?: string;
  EMBEDDINGS?: string;
  DAILY_EXECUTIONS?: string;
  DAILY_GATHERS?: string;
  DAILY_SUMMARIES?: string;
}
// RPC returns JSON data, not live nested proxies. Avoid recursive Rpc.Provider expansion.
type Client<T, K extends keyof T> = {
  [P in K]: T[P] extends (...args: infer A) => infer R
    ? (...args: A) => Promise<Awaited<R>>
    : never;
};
export type CorpusClient = Client<
  Corpus,
  | "register"
  | "list"
  | "start"
  | "stop"
  | "status"
  | "query"
  | "count"
  | "get"
  | "getBatch"
  | "labels"
  | "threads"
  | "replies"
  | "people"
  | "search"
  | "resolveChunks"
  | "kickIndex"
  | "overview"
  | "stats"
  | "quotas"
  | "reserveExecution"
  | "scan"
  | "grep"
  | "summary"
  | "saveSummary"
>;
export type FetchClient = Client<SharedFetch, "get" | "mail" | "embeddings">;
export const corpusClient = (env: Env, name: string) =>
  env.CORPUS.get(env.CORPUS.idFromName(name)) as unknown as CorpusClient;
export const fetchClient = (env: Env, name: string) =>
  env.UPSTREAM.get(env.UPSTREAM.idFromName(name)) as unknown as FetchClient;
