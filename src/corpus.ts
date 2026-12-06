import { DurableObject } from "cloudflare:workers";
import { Effect, Semaphore } from "effect";
import {
  CorpusConfig,
  attempt,
  hash,
  windowText,
  type Document,
  type Filters,
  type Job,
  type Task,
  type Json,
} from "./domain";
import { corpusClient, type Env } from "./env";
import { sharedFetch } from "./fetch";
import { discoverMailRepos, githubRepoTask, initialTasks, processTask, Upstream } from "./sources";
import { fetchMail } from "./mail";
import { SKIP_INDEX_KINDS, embed, indexDocuments, vectorId, type IndexableDoc } from "./embeddings";
import { RE2JS } from "re2js";
import { api } from "./sources";
import { publicUrl, USER_AGENT } from "./fetch";
import { SEED, SEED_SCHEMA, seedDocuments, seedWanted, tarFiles } from "./seed";
import {
  consolidate,
  isAutomatedIdentity,
  mailAddress,
  parseSeedPeopleDigest,
  peopleDocuments,
  roleLabel,
  roleTagsFromText,
  type SeedPerson,
} from "./people";
import { slug } from "./sources";
import { clusterCount, kmeans, topicDocuments, type Unit } from "./topics";

type Stored = {
  id: string;
  kind: string;
  title: string;
  text: string;
  url: string;
  date: string;
  author: string;
  thread: string;
  replyTo: string;
  state: string;
  labels: string;
  metadata: string;
  hash: string;
  version: string;
};
const unpack = (
  row: Stored,
): Omit<Stored, "labels" | "metadata"> & {
  labels: string[];
  metadata: { [key: string]: Json };
} => ({
  ...row,
  labels: JSON.parse(row.labels),
  metadata: JSON.parse(row.metadata),
});

export function where(filters: Filters, prefix = "") {
  const clauses: string[] = [],
    bindings: (string | number)[] = [];
  for (const key of ["kind", "state", "replyTo", "thread"] as const)
    if (filters[key]) {
      clauses.push(`${prefix}${key}=?`);
      bindings.push(filters[key]);
    }
  for (const [key, column] of [
    ["author", "author"],
    ["contains", "text"],
  ] as const)
    if (filters[key]) {
      clauses.push(`instr(lower(${prefix}${column}),lower(?))>0`);
      bindings.push(filters[key]);
    }
  if (filters.file) {
    clauses.push(`${prefix}id GLOB ?`);
    bindings.push(filters.file);
  }
  if (filters.since) {
    clauses.push(`${prefix}date>=?`);
    bindings.push(filters.since);
  }
  if (filters.until) {
    clauses.push(`${prefix}date<=?`);
    bindings.push(filters.until.slice(0, 10) + "T23:59:59.999Z");
  }
  if (filters.person) {
    // A person record lists every author alias it consolidates.
    clauses.push(
      `${prefix}author IN (SELECT a.value FROM documents p, json_each(p.metadata,'$.aliases') a WHERE p.id=? AND p.version=${prefix || "documents."}version)`,
    );
    bindings.push(filters.person);
  }
  if (filters.label) {
    clauses.push(`EXISTS (SELECT 1 FROM json_each(${prefix}labels) WHERE value=?)`);
    bindings.push(filters.label);
  }
  return {
    sql: clauses.length ? " AND " + clauses.join(" AND ") : "",
    bindings,
  };
}

const MAX_OFFSET = 100_000;
const MAX_SEED_BYTES = 256 * 1024 * 1024;
const SEED_CHUNK = 1_000_000;
const SKIP_KINDS_SQL = [...SKIP_INDEX_KINDS].map((k) => `'${k}'`).join(",");
const SEARCH_STOP_WORDS = new Set([
  "a",
  "about",
  "after",
  "all",
  "also",
  "an",
  "and",
  "any",
  "are",
  "as",
  "at",
  "be",
  "because",
  "been",
  "before",
  "being",
  "between",
  "both",
  "but",
  "by",
  "can",
  "could",
  "did",
  "do",
  "does",
  "each",
  "few",
  "for",
  "from",
  "had",
  "has",
  "have",
  "how",
  "if",
  "in",
  "into",
  "is",
  "it",
  "its",
  "just",
  "like",
  "many",
  "may",
  "might",
  "more",
  "most",
  "much",
  "must",
  "no",
  "not",
  "now",
  "of",
  "on",
  "only",
  "or",
  "other",
  "our",
  "out",
  "over",
  "own",
  "same",
  "shall",
  "should",
  "so",
  "some",
  "such",
  "than",
  "that",
  "the",
  "their",
  "them",
  "then",
  "there",
  "these",
  "they",
  "this",
  "those",
  "through",
  "to",
  "under",
  "until",
  "up",
  "use",
  "used",
  "using",
  "versus",
  "very",
  "vs",
  "was",
  "we",
  "were",
  "what",
  "when",
  "where",
  "which",
  "while",
  "who",
  "why",
  "will",
  "with",
  "would",
  "you",
  "your",
]);

function searchGroupKey(
  row: { id: string; kind: string; thread?: string },
  filters: Filters,
): string {
  if (!filters.file && row.kind === "drafts") return row.id.replace(/-\d{2}$/, "");
  if (
    !filters.thread &&
    !filters.file &&
    (row.kind === "threads" || row.kind === "issues" || row.kind === "pulls")
  )
    return (row.thread || row.id).replace(/\/details$/, "");
  return row.id;
}

export type ChunkHit = {
  id: string;
  hash: string;
  score: number;
  startLine: number;
  endLine: number;
};

function continuation(hasMore: boolean, next: number) {
  if (!hasMore) return { nextOffset: null as number | null };
  if (next > MAX_OFFSET)
    return {
      nextOffset: null as number | null,
      truncated: true,
      reason: `Pagination limit (offset ${MAX_OFFSET}) reached; narrow results with since, until, kind, author, person, thread, state, or label.`,
    };
  return { nextOffset: next as number | null };
}

export class Corpus extends DurableObject<Env> {
  private writer = Semaphore.makeUnsafe(1);
  private writing = false;
  private cancelled = new Set<string>();
  private cachedIndexing?: {
    version: string;
    docs: number;
    vecs: number;
    indexed: number;
    eligible: number;
  };
  private cachedRoles?: {
    version: string;
    leadership: { name: string; role: string; email?: string; affiliation?: string }[];
    seedPeople: SeedPerson[];
    byKey: Map<string, { roles: string[]; affiliation?: string }>;
    exactAuthors: { author: string; roles: string[] }[];
    hasMetadataRole: boolean;
  };
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS documents (
      version TEXT, id TEXT, kind TEXT, title TEXT, text TEXT, url TEXT, date TEXT,
      author TEXT, thread TEXT, replyTo TEXT, state TEXT, labels TEXT, metadata TEXT, hash TEXT,
      PRIMARY KEY(version,id))`);
    ctx.storage.sql.exec("DROP INDEX IF EXISTS by_kind_date");
    ctx.storage.sql.exec(
      "CREATE INDEX IF NOT EXISTS by_kind_date_id ON documents(version,kind,date,id)",
    );
    ctx.storage.sql.exec(
      "CREATE INDEX IF NOT EXISTS by_kind_state ON documents(version,kind,state,date,id)",
    );
    ctx.storage.sql.exec(
      "CREATE INDEX IF NOT EXISTS by_date ON documents(version,date,id,kind,hash)",
    );
    ctx.storage.sql.exec("CREATE INDEX IF NOT EXISTS by_url ON documents(version,url)");
    ctx.storage.sql.exec("CREATE INDEX IF NOT EXISTS by_thread ON documents(version,thread)");
    ctx.storage.sql.exec("CREATE INDEX IF NOT EXISTS by_reply ON documents(version,replyTo)");
    ctx.storage.sql.exec("CREATE INDEX IF NOT EXISTS by_author ON documents(version,author)");
    ctx.storage.sql.exec(
      "CREATE VIRTUAL TABLE IF NOT EXISTS search USING fts5(version UNINDEXED,id UNINDEXED,title,text)",
    );
    ctx.storage.sql.exec(
      "CREATE TABLE IF NOT EXISTS tasks (id INTEGER PRIMARY KEY, job TEXT, task TEXT, done INTEGER DEFAULT 0, UNIQUE(job,task))",
    );
    ctx.storage.sql.exec("CREATE INDEX IF NOT EXISTS pending_tasks ON tasks(job,done,id)");
    ctx.storage.sql.exec(
      "CREATE TABLE IF NOT EXISTS registry (name TEXT PRIMARY KEY, config TEXT)",
    );
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS quota (day TEXT PRIMARY KEY, used INTEGER)");
    ctx.storage.sql.exec("DROP TABLE IF EXISTS indexed");
    ctx.storage.sql.exec(
      "CREATE TABLE IF NOT EXISTS vectors (id TEXT, hash TEXT, chunks INTEGER, corpus TEXT, complete INTEGER NOT NULL DEFAULT 1, PRIMARY KEY(id,hash))",
    );
    try {
      ctx.storage.sql.exec("ALTER TABLE vectors ADD COLUMN complete INTEGER NOT NULL DEFAULT 1");
    } catch {
      // Column already exists on newer snapshots.
    }
    ctx.storage.sql.exec(
      "CREATE TABLE IF NOT EXISTS summaries (key TEXT PRIMARY KEY, summary TEXT, model TEXT, created TEXT, partial INTEGER NOT NULL DEFAULT 0)",
    );
    try {
      ctx.storage.sql.exec("ALTER TABLE summaries ADD COLUMN partial INTEGER NOT NULL DEFAULT 0");
    } catch {
      // Column already exists on newer snapshots.
    }
    ctx.storage.sql.exec(
      "CREATE TABLE IF NOT EXISTS unit_vectors (job TEXT, unit TEXT, title TEXT, date TEXT, vector BLOB, PRIMARY KEY(job,unit))",
    );
    ctx.storage.sql.exec(
      "CREATE TABLE IF NOT EXISTS identity_links (version TEXT, alias TEXT, personId TEXT, PRIMARY KEY(version,alias))",
    );
    ctx.storage.sql.exec(
      "CREATE TABLE IF NOT EXISTS seed_blob (job TEXT, part INTEGER, data BLOB, PRIMARY KEY(job,part))",
    );
  }
  /** Atomic shared daily budget per kind (execute, gather, summary). */
  reserveExecution(limit: number, kind = "execute") {
    if (!Number.isSafeInteger(limit) || limit < 1) return false;
    const day = new Date().toISOString().slice(0, 10);
    const rows = this.ctx.storage.sql
      .exec<{ used: number }>(
        "INSERT INTO quota VALUES (?,1) ON CONFLICT(day) DO UPDATE SET used=used+1 WHERE used < ? RETURNING used",
        `${kind}:${day}`,
        limit,
      )
      .toArray();
    this.ctx.storage.sql.exec("DELETE FROM quota WHERE substr(day,-10)<?", day);
    return rows.length > 0;
  }
  quotas() {
    const day = new Date().toISOString().slice(0, 10);
    return this.ctx.storage.sql
      .exec<{ day: string; used: number }>(
        "SELECT day, used FROM quota WHERE substr(day,-10)=?",
        day,
      )
      .toArray()
      .map((r) => ({ kind: r.day.slice(0, -11), used: r.used }));
  }
  summary(key: string) {
    const row = this.ctx.storage.sql
      .exec<{
        summary: string;
        model: string;
        created: string;
        partial: number;
      }>("SELECT summary,model,created,partial FROM summaries WHERE key=?", key)
      .toArray()[0];
    return row ? { ...row, partial: Boolean(row.partial) } : null;
  }
  saveSummary(key: string, model: string, summary: string, partial = false) {
    this.ctx.storage.sql.exec(
      "INSERT OR REPLACE INTO summaries (key,summary,model,created,partial) VALUES (?,?,?,?,?)",
      key,
      summary,
      model,
      new Date().toISOString(),
      partial ? 1 : 0,
    );
  }
  private active() {
    return this.ctx.storage.sql
      .exec<{ version: string }>("SELECT version FROM publication LIMIT 1")
      .toArray()[0]?.version;
  }
  private ensurePublication() {
    this.ctx.storage.sql.exec(
      "CREATE TABLE IF NOT EXISTS publication (version TEXT PRIMARY KEY, published TEXT)",
    );
  }
  async register(config: CorpusConfig) {
    const value = CorpusConfig.parse(config);
    this.ctx.storage.sql.exec(
      "INSERT OR REPLACE INTO registry VALUES (?,?)",
      value.name,
      JSON.stringify(value),
    );
  }
  list() {
    return this.ctx.storage.sql
      .exec<{ name: string; config: string }>("SELECT * FROM registry ORDER BY name")
      .toArray()
      .map((r) => ({ name: r.name, config: JSON.parse(r.config) }));
  }
  private cleanStaging(keep?: string) {
    const active = keep ?? this.active() ?? "";
    this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec("DELETE FROM tasks");
      this.ctx.storage.sql.exec("DELETE FROM documents WHERE version != ?", active);
      this.ctx.storage.sql.exec("DELETE FROM search WHERE version != ?", active);
      this.ctx.storage.sql.exec("DELETE FROM unit_vectors");
      this.ctx.storage.sql.exec("DELETE FROM identity_links");
      this.ctx.storage.sql.exec("DELETE FROM seed_blob");
    });
  }
  private async jobActive(jobId: string) {
    if (this.cancelled.has(jobId)) return false;
    const current = await this.ctx.storage.get<Job>("job");
    return !this.cancelled.has(jobId) && current?.id === jobId && current.state === "running";
  }
  async start(input: unknown, options?: { publicBudget?: number }) {
    return Effect.runPromise(
      this.writer.withPermits(1)(attempt(() => this.startJob(input, options))),
    );
  }
  private async startJob(input: unknown, options?: { publicBudget?: number }) {
    let config = CorpusConfig.parse(input);
    if (
      !config.group &&
      !config.lists?.length &&
      !config.repos?.length &&
      !config.drafts?.length &&
      !config.rfcs?.length &&
      !config.recentDays &&
      !["rfcs", "groups"].includes(config.name)
    )
      config = { ...config, group: config.name };
    const running = await this.reconcileDeadJob();
    if (running?.state === "running") return { ...running, joined: true };
    this.ensurePublication();
    if (options?.publicBudget !== undefined) {
      const finished = Date.parse(running?.finished ?? "");
      if (this.active() && running?.state === "done" && Date.now() - finished < 86400_000)
        return { reused: true, ...(await this.status()) };
      if (
        !Number.isSafeInteger(options.publicBudget) ||
        options.publicBudget < 1 ||
        !(await corpusClient(this.env, "_registry").reserveExecution(
          options.publicBudget,
          "gather",
        ))
      )
        throw new Error("Daily shared gather budget reached; existing corpora remain readable.");
    }
    const bareGroup =
      config.group === config.name &&
      !config.lists?.length &&
      !config.repos?.length &&
      !config.drafts?.length &&
      !config.rfcs?.length &&
      !config.recentDays;
    const bareList =
      !config.group &&
      config.lists?.length === 1 &&
      config.lists[0] === config.name &&
      !config.repos?.length &&
      !config.drafts?.length &&
      !config.rfcs?.length &&
      !config.recentDays;
    const seedName =
      !this.active() && (bareGroup || bareList || config.name === "groups")
        ? config.name === "groups"
          ? "_groups"
          : config.name
        : undefined;
    const seed = seedName ? await this.seedTask(seedName) : undefined;
    const job: Job = {
      id: crypto.randomUUID(),
      config,
      state: "running",
      started: new Date().toISOString(),
      completed: 0,
      ...(seed ? { seed: true } : {}),
    };
    const tasks = seed ? [seed] : initialTasks(config);
    if (!tasks.length) throw new Error("No sources configured");
    this.cancelled.clear();
    this.cleanStaging();
    this.ctx.storage.transactionSync(() => {
      for (const task of tasks) this.enqueue(job.id, task);
    });
    await this.ctx.storage.put("job", job);
    await this.ctx.storage.setAlarm(Date.now() + 1);
    return job;
  }
  /** A prebuilt ietf-llm snapshot, when the seed store covers this corpus. */
  private async seedTask(name: string): Promise<Task | undefined> {
    try {
      const index = JSON.parse(
        (await sharedFetch(this.env, `${SEED}/index.json`, "application/json", 3600)).body,
      );
      if (
        index.schema_version !== SEED_SCHEMA ||
        !index.corpora?.some((c: { name?: string }) => c.name === name)
      )
        return;
      const manifest = JSON.parse(
        (await sharedFetch(this.env, `${SEED}/${name}/manifest.json`, "application/json", 3600))
          .body,
      );
      if (
        !/^[a-zA-Z0-9._-]+\/[a-zA-Z0-9._-]+\.tar\.gz$/.test(manifest.bundle) ||
        manifest.bundle.includes("..") ||
        !/^[0-9a-f]{64}$/.test(manifest.bundle_sha256)
      )
        return;
      return {
        type: "seed",
        url: publicUrl(`${SEED}/${manifest.bundle}`).href,
        data: {
          sha256: manifest.bundle_sha256,
          version: String(manifest.version),
          done: 0,
        },
      };
    } catch {
      return; // Seed store unavailable: gather cold.
    }
  }
  /** After publishing a seed snapshot, fetch only newer mailing-list messages via IMAP. */
  private async mailDeltaTask(version: string, group: string): Promise<Task | undefined> {
    try {
      const res = await sharedFetch(
        this.env,
        api("group/group", { acronym: group }),
        "application/json",
        300,
      );
      const data = JSON.parse(res.body) as {
        objects?: { list_email?: string }[];
      };
      const email = data.objects?.[0]?.list_email;
      const list = email ? String(email).split("@")[0] : "";
      if (!/^[a-z0-9][a-z0-9._-]+$/.test(list)) return;
      const latest = this.ctx.storage.sql
        .exec<{ d: string | null }>(
          "SELECT max(date) d FROM documents WHERE version=? AND kind='threads' AND date!=''",
          version,
        )
        .one().d;
      const since =
        latest?.slice(0, 10) ?? new Date(Date.now() - 30 * 86400_000).toISOString().slice(0, 10);
      return {
        type: "mail",
        url: list,
        data: { since, append: true },
      };
    } catch {
      return;
    }
  }
  private async reconcileDeadJob(): Promise<Job | undefined> {
    const job = await this.ctx.storage.get<Job>("job");
    if (!job || job.state !== "running") return job;
    const alarm = await this.ctx.storage.getAlarm();
    const last = Date.parse(job.updated ?? job.started);
    if (alarm === null && Date.now() - last > 60_000) {
      const failed: Job = {
        ...job,
        state: "failed",
        error: "Gather interrupted before completion (worker resource limit); retry.",
        finished: new Date().toISOString(),
      };
      this.ensurePublication();
      this.cleanStaging();
      await this.ctx.storage.put("job", failed);
      return failed;
    }
    return job;
  }
  /**
   * Download the seed archive once into `seed_blob` (1 MB SQLite chunks) while
   * hashing with SHA-256, verify the manifest digest before parsing any record,
   * then stream bounded passes from that immutable verified copy.
   */
  private async seedPass(job: Job, taskId: number, task: Task) {
    const data = task.data as {
      sha256: string;
      done: number;
      verified?: boolean;
    };
    const passStart = Date.now();
    if (!data.verified) {
      const response = await fetch(publicUrl(task.url), {
        redirect: "manual",
        headers: { "User-Agent": USER_AGENT },
      });
      if (!response.ok || !response.body) {
        await response.body?.cancel();
        throw new Error(`Seed store returned ${response.status}`);
      }
      const digest = new (crypto as unknown as { DigestStream: typeof DigestStream }).DigestStream(
        "SHA-256",
      );
      digest.digest.catch(() => {});
      const hashWriter = digest.getWriter();
      const reader = response.body.getReader();
      let part = 0,
        totalBytes = 0;
      let buf = new Uint8Array(SEED_CHUNK);
      let fill = 0;
      this.ctx.storage.sql.exec("DELETE FROM seed_blob WHERE job=?", job.id);
      const flushChunk = (slice: Uint8Array) => {
        if (this.cancelled.has(job.id)) return false;
        this.ctx.storage.sql.exec("INSERT INTO seed_blob VALUES (?,?,?)", job.id, part++, slice);
        return true;
      };
      try {
        while (true) {
          const item = await reader.read();
          if (item.done) break;
          if (!(await this.jobActive(job.id))) {
            await reader.cancel();
            await hashWriter.abort().catch(() => {});
            return;
          }
          const chunk = item.value;
          totalBytes += chunk.byteLength;
          if (totalBytes > MAX_SEED_BYTES) throw new Error("Seed bundle exceeds 256 MiB limit");
          await hashWriter.write(chunk);
          let off = 0;
          while (off < chunk.byteLength) {
            const take = Math.min(SEED_CHUNK - fill, chunk.byteLength - off);
            buf.set(chunk.subarray(off, off + take), fill);
            fill += take;
            off += take;
            if (fill === SEED_CHUNK) {
              if (!flushChunk(buf)) return;
              buf = new Uint8Array(SEED_CHUNK);
              fill = 0;
            }
          }
        }
      } catch (err) {
        await reader.cancel().catch(() => {});
        await hashWriter.abort().catch(() => {});
        throw err;
      }
      if (fill > 0 && !flushChunk(buf.subarray(0, fill))) return;
      await hashWriter.close();
      const actual = [...new Uint8Array(await digest.digest)]
        .map((x) => x.toString(16).padStart(2, "0"))
        .join("");
      if (actual !== data.sha256) throw new Error("Seed bundle checksum mismatch");
      if (!(await this.jobActive(job.id))) return;
      data.verified = true;
      this.ctx.storage.sql.exec(
        "UPDATE tasks SET task=? WHERE id=?",
        JSON.stringify({ ...task, data }),
        taskId,
      );
      if (Date.now() - passStart > 4_000) {
        if (!(await this.jobActive(job.id))) return;
        await this.ctx.storage.put("job", {
          ...job,
          completed: job.completed + 1,
          updated: new Date().toISOString(),
        });
        if (!this.cancelled.has(job.id)) await this.ctx.storage.setAlarm(Date.now() + 50);
        return;
      }
    }
    let nextPart = 0;
    const verifiedStream = new ReadableStream<Uint8Array<ArrayBuffer>>({
      pull: (controller) => {
        const row = this.ctx.storage.sql
          .exec<{ data: ArrayBuffer }>(
            "SELECT data FROM seed_blob WHERE job=? AND part=?",
            job.id,
            nextPart++,
          )
          .toArray()[0];
        if (!row) controller.close();
        else controller.enqueue(new Uint8Array(row.data));
      },
    });
    let budget = 0,
      docsWritten = 0,
      resumeAt: number | undefined,
      batch: Document[] = [];
    for await (const entry of tarFiles(
      verifiedStream.pipeThrough(new DecompressionStream("gzip")),
      (index, path, size) => index >= data.done && seedWanted(path, size),
    )) {
      if (!(await this.jobActive(job.id))) return;
      const produced = seedDocuments(job.config.name, entry.path, entry.text);
      batch.push(...produced);
      docsWritten += produced.length;
      budget += entry.text.length;
      if (batch.length >= 500) {
        if (!(await this.writeDocs(job.id, batch))) return;
        batch = [];
      }
      // Bound bytes, document count (threads split into many small messages), and wall time per alarm.
      if (budget > 8_000_000 || docsWritten >= 1500 || Date.now() - passStart > 8_000) {
        resumeAt = entry.index + 1;
        break;
      }
    }
    if (batch.length && !(await this.writeDocs(job.id, batch))) return;
    if (!(await this.jobActive(job.id))) return;
    if (resumeAt !== undefined) {
      this.ctx.storage.sql.exec(
        "UPDATE tasks SET task=? WHERE id=?",
        JSON.stringify({ ...task, data: { ...data, done: resumeAt } }),
        taskId,
      );
    } else {
      this.ctx.storage.sql.exec("DELETE FROM seed_blob WHERE job=?", job.id);
      this.ctx.storage.sql.exec("UPDATE tasks SET done=1 WHERE id=?", taskId);
    }
    if (!(await this.jobActive(job.id))) return;
    await this.ctx.storage.put("job", {
      ...job,
      completed: job.completed + 1,
      updated: new Date().toISOString(),
    });
    if (!this.cancelled.has(job.id)) await this.ctx.storage.setAlarm(Date.now() + 250);
  }
  private insert(version: string, docs: (Document & { hash: string })[]) {
    for (const d of docs) {
      // Check PRIMARY KEY(version,id) in O(log N) to avoid O(N) unindexed FTS5 DELETE scans on fresh inserts.
      const existed =
        this.ctx.storage.sql
          .exec("SELECT 1 FROM documents WHERE version=? AND id=?", version, d.id)
          .toArray().length > 0;
      this.ctx.storage.sql.exec(
        "INSERT OR REPLACE INTO documents VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
        version,
        d.id,
        d.kind,
        d.title,
        d.text,
        d.url,
        d.date ?? "",
        d.author ?? "",
        d.thread ?? "",
        d.replyTo ?? "",
        d.state ?? "",
        JSON.stringify(d.labels ?? []),
        JSON.stringify(d.metadata ?? {}),
        d.hash,
      );
      if (existed)
        this.ctx.storage.sql.exec("DELETE FROM search WHERE version=? AND id=?", version, d.id);
      this.ctx.storage.sql.exec(
        "INSERT INTO search VALUES (?,?,?,?)",
        version,
        d.id,
        d.title,
        d.text,
      );
    }
  }
  private async writeDocs(version: string, docs: Document[]) {
    const hashed = await Promise.all(docs.map(async (d) => ({ ...d, hash: await hash(d.text) })));
    if (!(await this.jobActive(version))) return false;
    this.ctx.storage.transactionSync(() => this.insert(version, hashed));
    return true;
  }
  /**
   * Explicit phase state machine run after primary tasks drain:
   * - seed jobs: undefined -> delta (optional IMAP tail) -> publish
   * - cold jobs: undefined -> people -> topics -> final -> publish
   * Returns true while the newly entered phase has queued work.
   */
  private async advancePhase(job: Job) {
    if (job.seed) {
      if (job.config.group && job.phase !== "delta") {
        const delta = await this.mailDeltaTask(job.id, job.config.group);
        if (!(await this.jobActive(job.id))) return true;
        if (delta) return this.enterPhase(job, "delta", [delta]);
      }
      return false;
    }
    let phase = job.phase;
    if (!phase) {
      phase = "people";
      if (await this.enterPhase(job, phase, this.peopleTasks(job.id))) return true;
    }
    if (phase === "people") {
      await this.assemblePeople(job.id);
      phase = "topics";
      if (await this.enterPhase(job, phase, this.topicTasks(job.id))) return true;
    }
    if (phase === "topics") {
      await this.clusterTopics(job.id);
      await this.ctx.storage.put("job", {
        ...job,
        phase: "final",
        updated: new Date().toISOString(),
      });
    }
    return false;
  }
  private async enterPhase(job: Job, phase: string, tasks: Task[]) {
    this.ctx.storage.transactionSync(() => {
      for (const task of tasks) this.enqueue(job.id, task);
    });
    await this.ctx.storage.put("job", { ...job, phase, updated: new Date().toISOString() });
    if (!tasks.length) return false;
    await this.ctx.storage.setAlarm(Date.now() + 50);
    return true;
  }
  private peopleTasks(version: string): Task[] {
    const tasks: Task[] = this.ctx.storage.sql
      .exec<{ author: string }>(
        "SELECT DISTINCT author FROM documents WHERE version=? AND kind='threads' AND author!='' LIMIT 3000",
        version,
      )
      .toArray()
      .flatMap(({ author }) => {
        const address = mailAddress(author);
        return address
          ? [
              {
                type: "person-email",
                url: api("person/email", { address }),
                data: { alias: author },
              },
            ]
          : [];
      });
    const github = this.ctx.storage.sql
      .exec(
        "SELECT 1 FROM documents WHERE version=? AND kind IN ('issues','pulls') AND author!='' LIMIT 1",
        version,
      )
      .toArray().length;
    if (github)
      tasks.push({
        type: "person-github",
        url: api("person/personextresource", { name: "github_username" }),
      });
    return tasks;
  }
  private async assemblePeople(version: string) {
    const identities = this.ctx.storage.sql
      .exec<{ alias: string; count: number }>(
        "SELECT author alias, count(*) count FROM documents WHERE version=? AND author!='' AND kind IN ('threads','issues','pulls') GROUP BY author",
        version,
      )
      .toArray();
    const byLower = new Map(identities.map((i) => [i.alias.toLowerCase(), i.alias]));
    const links = this.ctx.storage.sql
      .exec<{ alias: string; personId: string }>(
        "SELECT alias, personId FROM identity_links WHERE version=?",
        version,
      )
      .toArray()
      .flatMap((r) => {
        const matched = byLower.get(r.alias.toLowerCase());
        return matched ? [{ alias: matched, personId: r.personId }] : [];
      });
    this.ctx.storage.sql.exec("DELETE FROM identity_links WHERE version=?", version);
    if (identities.length) {
      const rolesByKey = new Map<string, string[]>();
      const pushRole = (k: string, r: string) => {
        const list = rolesByKey.get(k);
        if (list) {
          if (!list.includes(r)) list.push(r);
        } else rolesByKey.set(k, [r]);
      };
      for (const row of this.ctx.storage.sql
        .exec<{ metadata: string }>(
          "SELECT metadata FROM documents WHERE version=? AND kind='roles'",
          version,
        )
        .toArray()) {
        const m = JSON.parse(row.metadata) as { name?: string; person?: string; email?: string };
        const label = m.name ? roleLabel(slug(m.name)) : "";
        if (!label) continue;
        if (m.person) pushRole(`id:${slug(m.person)}`, label);
        if (m.email) pushRole(`email:${slug(m.email).toLowerCase()}`, label);
      }
      for (const row of this.ctx.storage.sql
        .exec<{ metadata: string }>(
          "SELECT metadata FROM documents WHERE version=? AND kind='draft-authors'",
          version,
        )
        .toArray()) {
        const m = JSON.parse(row.metadata) as { person?: string; email?: string };
        if (m.person) pushRole(`id:${slug(m.person)}`, "Author");
        if (m.email) pushRole(`email:${slug(m.email).toLowerCase()}`, "Author");
      }
      await this.writeDocs(version, peopleDocuments(consolidate(identities, links), rolesByKey));
    }
  }
  /** One unit per mail thread or top-level issue/PR, embedded in batches of 32. */
  private topicTasks(version: string): Task[] {
    if (!this.env.AI) return [];
    const rows = this.ctx.storage.sql
      .exec<{
        id: string;
        kind: string;
        title: string;
        text: string;
        date: string;
        thread: string;
      }>(
        "SELECT id,kind,title,substr(text,1,1500) text,date,thread FROM documents WHERE version=? AND kind IN ('threads','issues','pulls') AND id NOT LIKE '%/comments/%' AND id NOT LIKE '%/details' ORDER BY date",
        version,
      )
      .toArray();
    const units = new Map<string, Unit & { text: string }>();
    for (const r of rows) {
      const key = r.kind === "threads" ? r.thread || r.id : r.id;
      const seen = units.get(key);
      if (seen) seen.date = r.date > seen.date ? r.date : seen.date;
      else units.set(key, { id: key, title: r.title, date: r.date, text: r.text });
    }
    const all = [...units.values()].slice(-6000);
    if (all.length < 4) return [];
    const tasks: Task[] = [];
    for (let i = 0; i < all.length; i += 32)
      tasks.push({
        type: "topic-embed",
        url: `topics:${i}`,
        data: { units: all.slice(i, i + 32) },
      });
    return tasks;
  }
  private async embedUnits(version: string, task: Task) {
    const units = task.data!.units as (Unit & { text: string })[];
    const vectors = await embed(
      this.env,
      units.map((u) => `${u.title}\n${u.text}`.slice(0, 2000)),
    );
    this.ctx.storage.transactionSync(() => {
      units.forEach((u, i) =>
        this.ctx.storage.sql.exec(
          "INSERT OR REPLACE INTO unit_vectors VALUES (?,?,?,?,?)",
          version,
          u.id,
          u.title,
          u.date,
          new Float32Array(vectors[i]).buffer,
        ),
      );
    });
    return { docs: [], tasks: [] };
  }
  private async clusterTopics(version: string) {
    const rows = this.ctx.storage.sql
      .exec<{ unit: string; title: string; date: string; vector: ArrayBuffer }>(
        "SELECT unit,title,date,vector FROM unit_vectors WHERE job=? ORDER BY unit",
        version,
      )
      .toArray();
    this.ctx.storage.sql.exec("DELETE FROM unit_vectors WHERE job=?", version);
    if (rows.length < 4) return;
    const assignment = kmeans(
      rows.map((r) => new Float32Array(r.vector)),
      clusterCount(rows.length),
    );
    await this.writeDocs(
      version,
      topicDocuments(
        rows.map((r) => ({ id: r.unit, title: r.title, date: r.date })),
        assignment,
      ),
    );
  }
  private enqueue(job: string, task: Task) {
    this.ctx.storage.sql.exec(
      "INSERT OR IGNORE INTO tasks(job,task) VALUES (?,?)",
      job,
      JSON.stringify(task),
    );
  }
  /** Read-only status snapshot: never mutates staging or job state while an alarm may be executing. */
  async status() {
    this.ensurePublication();
    const job = await this.ctx.storage.get<Job>("job");
    return {
      job,
      publication: this.ctx.storage.sql.exec("SELECT * FROM publication").toArray(),
      pending: this.ctx.storage.sql
        .exec<{ n: number }>("SELECT count(*) n FROM tasks WHERE done=0")
        .one().n,
    };
  }
  async stop() {
    const job = await this.ctx.storage.get<Job>("job");
    if (job?.state === "running") {
      this.cancelled.add(job.id);
      await this.ctx.storage.put("job", {
        ...job,
        state: "cancelled",
        finished: new Date().toISOString(),
      });
      // Clean staging immediately when idle; if an alarm holds the writer lock,
      // alarm()'s finally block cleans staging once the running pass aborts.
      if (!this.writing) {
        this.ensurePublication();
        this.cleanStaging();
      }
    }
    await this.ctx.storage.deleteAlarm();
    return this.status();
  }
  private async publishJob(job: Job) {
    if (!(await this.jobActive(job.id))) return;
    const staged = this.ctx.storage.sql
      .exec<{ n: number }>("SELECT count(*) n FROM documents WHERE version=?", job.id)
      .one().n;
    if (!staged)
      throw new Error(
        this.active()
          ? "Refresh produced no documents; kept the old snapshot"
          : "Gather produced no documents",
      );
    const version = job.id;
    this.cachedIndexing = undefined;
    this.cachedRoles = undefined;
    this.ctx.storage.transactionSync(() => {
      this.ensurePublication();
      this.ctx.storage.sql.exec("DELETE FROM publication");
      this.ctx.storage.sql.exec(
        "INSERT INTO publication VALUES (?,?)",
        version,
        new Date().toISOString(),
      );
      this.ctx.storage.sql.exec("DELETE FROM search WHERE version != ?", version);
      this.ctx.storage.sql.exec("DELETE FROM documents WHERE version != ?", version);
      this.ctx.storage.sql.exec("DELETE FROM tasks");
      this.ctx.storage.sql.exec("DELETE FROM identity_links");
      this.ctx.storage.sql.exec("DELETE FROM seed_blob");
    });
    await this.ctx.storage.put("job", {
      ...job,
      state: "done",
      finished: new Date().toISOString(),
    });
    if (this.env.VECTORS) await this.ctx.storage.setAlarm(Date.now() + 250);
  }
  async alarm() {
    return Effect.runPromise(
      this.writer.withPermits(1)(
        attempt(async () => {
          this.writing = true;
          try {
            await this.tick();
          } finally {
            this.writing = false;
            const job = await this.ctx.storage.get<Job>("job");
            if (job?.state === "cancelled" || (job && this.cancelled.has(job.id))) {
              this.ensurePublication();
              this.cleanStaging();
            }
          }
        }),
      ),
    );
  }
  private async indexTick(initial: Job | undefined) {
    if (!this.env.VECTORS) return;
    this.ensurePublication();
    const version = this.active();
    const startedAt = Date.now();
    const BUDGET_MS = 5_000;

    // 1. Sweep stale vectors first (preserving rows if deleteByIds throws so we retry).
    while (Date.now() - startedAt < BUDGET_MS) {
      if ((await this.ctx.storage.get<Job>("job"))?.state === "running") return;
      const stale = this.ctx.storage.sql
        .exec<{ id: string; hash: string; chunks: number; corpus: string }>(
          `SELECT id, hash, chunks, corpus FROM vectors
           WHERE NOT EXISTS (
             SELECT 1 FROM documents d
             WHERE d.version=? AND d.id=vectors.id AND d.hash=vectors.hash
           )
           LIMIT 10`,
          this.active() ?? "",
        )
        .toArray();
      if (!stale.length) break;
      for (const row of stale) {
        const ids = await Promise.all(
          Array.from({ length: row.chunks }, (_, i) => vectorId(row.corpus, row.id, row.hash, i)),
        );
        for (let start = 0; start < ids.length; start += 1000)
          await this.env.VECTORS.deleteByIds(ids.slice(start, start + 1000));
        this.ctx.storage.sql.exec("DELETE FROM vectors WHERE id=? AND hash=?", row.id, row.hash);
        this.cachedIndexing = undefined;
        if (Date.now() - startedAt >= BUDGET_MS) {
          await this.ctx.storage.setAlarm(Date.now() + 250);
          return;
        }
      }
    }

    // 2. Index active, eligible documents not yet in Vectorize (keyset-paged, 32-chunk batched).
    const corpusName = initial?.config?.name;
    if (!version || !corpusName || this.env.EMBEDDINGS !== "on" || !this.env.AI) return;

    const saved = await this.ctx.storage.get<{
      version: string;
      date: string;
      id: string;
    }>("index_cursor");
    let cursor = saved?.version === version ? { date: saved.date, id: saved.id } : undefined;

    while (Date.now() - startedAt < BUDGET_MS) {
      if (
        (await this.ctx.storage.get<Job>("job"))?.state === "running" ||
        this.active() !== version
      )
        return;
      const pending = this.ctx.storage.sql
        .exec<IndexableDoc & { date: string }>(
          `SELECT id, kind, text, date, hash FROM documents d
           WHERE d.version = ?
             AND d.kind NOT IN (${SKIP_KINDS_SQL})
             ${cursor ? "AND (d.date, d.id) < (?, ?)" : ""}
             AND NOT EXISTS (
               SELECT 1 FROM vectors v WHERE v.id = d.id AND v.hash = d.hash AND (v.complete = 1 OR v.complete <= -3)
             )
           ORDER BY d.date DESC, d.id DESC
           LIMIT 32`,
          version,
          ...(cursor ? [cursor.date, cursor.id] : []),
        )
        .toArray();
      if (!pending.length) {
        if (saved) await this.ctx.storage.delete("index_cursor");
        return;
      }
      // Group small documents together to fill 32-chunk Workers AI / Vectorize batches.
      const groups: (IndexableDoc & { date: string })[][] = [];
      let current: (IndexableDoc & { date: string })[] = [];
      let chars = 0;
      for (const doc of pending) {
        if (current.length && chars + doc.text.length > 32_000) {
          groups.push(current);
          current = [];
          chars = 0;
        }
        current.push(doc);
        chars += doc.text.length;
      }
      if (current.length) groups.push(current);

      const indexBatch = async (docs: (IndexableDoc & { date: string })[]) => {
        const counts = await indexDocuments(this.env, corpusName, docs, (prepared) => {
          // Record pending chunk counts BEFORE the first Vectorize upsert so mid-batch failures still sweep cleanly.
          for (const doc of docs) {
            this.ctx.storage.sql.exec(
              "INSERT OR REPLACE INTO vectors (id, hash, chunks, corpus, complete) VALUES (?,?,?,?,0)",
              doc.id,
              doc.hash,
              prepared.get(doc.id) ?? 0,
              corpusName,
            );
          }
          this.cachedIndexing = undefined;
        });
        // Mark complete only after every chunk batch has been upserted to Vectorize.
        for (const doc of docs) {
          this.ctx.storage.sql.exec(
            "INSERT OR REPLACE INTO vectors (id, hash, chunks, corpus, complete) VALUES (?,?,?,?,1)",
            doc.id,
            doc.hash,
            counts.get(doc.id) ?? 0,
            corpusName,
          );
        }
        this.cachedIndexing = undefined;
      };

      for (const group of groups) {
        if (
          (await this.ctx.storage.get<Job>("job"))?.state === "running" ||
          this.active() !== version
        )
          return;
        try {
          await indexBatch(group);
        } catch {
          const markFailed = (doc: IndexableDoc) => {
            this.ctx.storage.sql.exec(
              `INSERT INTO vectors (id, hash, chunks, corpus, complete) VALUES (?,?,0,?,-1)
               ON CONFLICT(id, hash) DO UPDATE SET complete = CASE WHEN complete < 0 THEN complete - 1 ELSE -1 END`,
              doc.id,
              doc.hash,
              corpusName,
            );
            this.cachedIndexing = undefined;
          };
          if (group.length === 1) {
            markFailed(group[0]);
          } else {
            // Isolate poison-pill documents so one failing doc cannot permanently stall index_cursor.
            for (const doc of group) {
              if (
                (await this.ctx.storage.get<Job>("job"))?.state === "running" ||
                this.active() !== version
              )
                return;
              try {
                await indexBatch([doc]);
              } catch {
                markFailed(doc);
              }
            }
          }
        }
        const last = group.at(-1)!;
        cursor = { date: last.date, id: last.id };
        if (
          (await this.ctx.storage.get<Job>("job"))?.state === "running" ||
          this.active() !== version
        )
          return;
        if (Date.now() - startedAt >= BUDGET_MS) {
          await this.ctx.storage.put("index_cursor", { version, ...cursor });
          await this.ctx.storage.setAlarm(Date.now() + 250);
          return;
        }
      }
    }
    if (cursor) await this.ctx.storage.put("index_cursor", { version, ...cursor });
    await this.ctx.storage.setAlarm(Date.now() + 250);
  }
  private async tick() {
    const initial = await this.ctx.storage.get<Job>("job");
    if (!initial || initial.state !== "running") {
      await this.indexTick(initial);
      return;
    }
    let job: Job = initial;
    const startedAt = Date.now();
    for (let processed = 0; processed < 12; processed++) {
      if (processed > 0 && Date.now() - startedAt > 3500) {
        await this.ctx.storage.setAlarm(Date.now() + 50);
        return;
      }
      const next: { id: number; task: string } | undefined = this.ctx.storage.sql
        .exec<{ id: number; task: string }>(
          "SELECT id,task FROM tasks WHERE job=? AND done=0 ORDER BY id LIMIT 1",
          job.id,
        )
        .toArray()[0];
      try {
        if (!next) {
          if (await this.advancePhase(job)) return;
          await this.publishJob(job);
          return;
        }
        const task: Task = JSON.parse(next.task);
        if (task.type === "seed") return await this.seedPass(job, next.id, task);
        const result =
          task.type === "mail"
            ? await fetchMail(task, this.env).then((r) =>
                typeof task.data?.group === "string" && !task.data?.append
                  ? {
                      docs: r.docs,
                      tasks: [
                        ...r.tasks,
                        ...discoverMailRepos(r.docs, task.data.group).map(githubRepoTask),
                      ],
                    }
                  : r,
              )
            : task.type === "topic-embed"
              ? await this.embedUnits(job.id, task)
              : await Effect.runPromise(
                  processTask(task).pipe(
                    Effect.provideService(Upstream, {
                      get: (url, accept, ttl) =>
                        attempt(() => sharedFetch(this.env, url, accept, ttl)),
                    }),
                  ),
                );
        const identityLinks: { alias: string; personId: string }[] = [];
        const regularDocs: Document[] = [];
        for (const d of result.docs) {
          if (d.kind === "identity-links") {
            const meta = d.metadata as { alias?: string; personId?: string };
            if (meta?.alias && meta?.personId)
              identityLinks.push({
                alias: meta.alias,
                personId: meta.personId,
              });
          } else {
            regularDocs.push(d);
          }
        }
        const docs = await Promise.all(
          regularDocs.map(async (d) => ({ ...d, hash: await hash(d.text) })),
        );
        for (const d of docs) {
          if (new TextEncoder().encode(JSON.stringify(d)).byteLength > 1_900_000)
            throw new Error(`Document ${d.id} exceeds SQLite row limit; narrow the source`);
        }
        const current = await this.ctx.storage.get<Job>("job");
        if (current?.id !== job.id || current.state !== "running") return;
        this.ctx.storage.transactionSync(() => {
          this.insert(job!.id, docs);
          for (const link of identityLinks)
            this.ctx.storage.sql.exec(
              "INSERT OR REPLACE INTO identity_links VALUES (?,?,?)",
              job!.id,
              link.alias,
              link.personId,
            );
          for (const t of result.tasks) this.enqueue(job!.id, t);
          this.ctx.storage.sql.exec("UPDATE tasks SET done=1 WHERE id=?", next.id);
        });
        job = {
          ...job,
          completed: job.completed + 1,
          updated: new Date().toISOString(),
        };
        await this.ctx.storage.put("job", job);
      } catch (error) {
        const current = await this.ctx.storage.get<Job>("job");
        if (current?.id !== job.id || current.state !== "running") return;
        const message = String(error);
        const parsedTask = next ? (JSON.parse(next.task) as Task) : undefined;
        const taskUrl = parsedTask?.url ?? "";
        const optional = Boolean(parsedTask?.data?.optional);
        // Skip gone sources (404/410) and Cloudflare-challenged Datatracker materials (403); anything else fails the job.
        const skippable =
          next &&
          (/returned (404|410)\b/.test(message) ||
            (/returned 403\b/.test(message) && /\/meeting\/[^/]+\/materials\//.test(taskUrl)));
        if (skippable) {
          this.ctx.storage.sql.exec("UPDATE tasks SET done=1 WHERE id=?", next.id);
          job = {
            ...job,
            completed: job.completed + 1,
            // Speculative probes (fallback GitHub orgs, ietfminutes.org) don't pollute job.skipped on 404/410.
            ...(optional ? {} : { skipped: [...(job.skipped ?? []), taskUrl].slice(0, 100) }),
          };
          await this.ctx.storage.put("job", job);
          continue;
        }
        // Mail delta before publishing a seed is best-effort: publish the verified seed on IMAP errors.
        if (job.phase === "delta") {
          if (next) this.ctx.storage.sql.exec("UPDATE tasks SET done=1 WHERE id=?", next.id);
          await this.publishJob({
            ...job,
            skipped: [...(job.skipped ?? []), `mail-delta(${taskUrl}): ${message}`].slice(0, 100),
          });
          return;
        }
        this.ensurePublication();
        this.cleanStaging();
        await this.ctx.storage.put("job", {
          ...job,
          state: "failed",
          error: `${taskUrl || "publication"}: ${message}`,
          finished: new Date().toISOString(),
        });
        return;
      }
    }
    if (await this.jobActive(job.id)) await this.ctx.storage.setAlarm(Date.now() + 50);
  }
  private roleIndex(version: string) {
    if (this.cachedRoles?.version === version) return this.cachedRoles;
    const byKey = new Map<string, { roles: string[]; affiliation?: string }>();
    const addKey = (raw: string | undefined, roles: string[], affiliation?: string) => {
      const k = raw?.trim().toLowerCase();
      if (!k || (!roles.length && !affiliation)) return;
      const cur = byKey.get(k);
      if (cur) {
        cur.roles = [...new Set([...cur.roles, ...roles])];
        if (!cur.affiliation && affiliation) cur.affiliation = affiliation;
      } else {
        byKey.set(k, { roles: [...new Set(roles)], ...(affiliation ? { affiliation } : {}) });
      }
    };
    const leadership: { name: string; role: string; email?: string; affiliation?: string }[] = [];
    const seenLeadership = new Set<string>();
    let seedPeople: SeedPerson[] = [];

    // 1. Seeded digests/people.md (covers all 42 pre-built seed corpora immediately).
    const seedDigest = this.ctx.storage.sql
      .exec<{ text: string }>(
        "SELECT text FROM documents WHERE version=? AND id='digests/people' LIMIT 1",
        version,
      )
      .toArray()[0];
    if (seedDigest) {
      const parsed = parseSeedPeopleDigest(seedDigest.text);
      seedPeople = parsed.people;
      for (const l of parsed.leadership) {
        const lk = `${l.role}:${l.name.toLowerCase()}`;
        if (!seenLeadership.has(lk)) {
          seenLeadership.add(lk);
          leadership.push(l);
        }
      }
      for (const p of parsed.people) {
        addKey(p.name, p.roles, p.affiliation);
        if (p.email) addKey(p.email, p.roles, p.affiliation);
      }
    }

    // 2. Datatracker group/role + doc/documentauthor + consolidated people records (cold-gathered corpora).
    const dtRolesByPerson = new Map<string, string[]>();
    const dtRolesByEmail = new Map<string, string[]>();
    const dtAffByPerson = new Map<string, string>();
    const dtAffByEmail = new Map<string, string>();
    const dtRoleRows = this.ctx.storage.sql
      .exec<{ metadata: string }>(
        "SELECT metadata FROM documents WHERE version=? AND kind='roles'",
        version,
      )
      .toArray();
    const dtRawLeadership: { role: string; personId: string; email: string }[] = [];
    for (const row of dtRoleRows) {
      const m = JSON.parse(row.metadata) as { name?: string; person?: string; email?: string };
      const role = m.name ? roleLabel(slug(m.name)) : "";
      if (!role) continue;
      const pid = m.person ? slug(m.person) : "";
      const email = m.email ? slug(m.email).toLowerCase() : "";
      if (pid) dtRolesByPerson.set(pid, [...new Set([...(dtRolesByPerson.get(pid) ?? []), role])]);
      if (email) {
        dtRolesByEmail.set(email, [...new Set([...(dtRolesByEmail.get(email) ?? []), role])]);
        addKey(email, [role]);
      }
      if (["Chair", "Area Director", "Secretary"].includes(role))
        dtRawLeadership.push({ role, personId: pid, email });
    }
    for (const row of this.ctx.storage.sql
      .exec<{ metadata: string }>(
        "SELECT metadata FROM documents WHERE version=? AND kind='draft-authors'",
        version,
      )
      .toArray()) {
      const m = JSON.parse(row.metadata) as {
        person?: string;
        email?: string;
        affiliation?: string;
      };
      const pid = m.person ? slug(m.person) : "";
      const email = m.email ? slug(m.email).toLowerCase() : "";
      const aff = typeof m.affiliation === "string" ? m.affiliation.trim() : "";
      if (pid) {
        dtRolesByPerson.set(pid, [...new Set([...(dtRolesByPerson.get(pid) ?? []), "Author"])]);
        if (aff && !dtAffByPerson.has(pid)) dtAffByPerson.set(pid, aff);
      }
      if (email) {
        dtRolesByEmail.set(email, [...new Set([...(dtRolesByEmail.get(email) ?? []), "Author"])]);
        if (aff && !dtAffByEmail.has(email)) dtAffByEmail.set(email, aff);
        addKey(email, ["Author"], aff || undefined);
      }
    }
    const nameByPersonId = new Map<string, string>();
    const nameByEmail = new Map<string, string>();
    for (const row of this.ctx.storage.sql
      .exec<{ title: string; metadata: string }>(
        "SELECT title, metadata FROM documents WHERE version=? AND kind='people'",
        version,
      )
      .toArray()) {
      const m = JSON.parse(row.metadata) as {
        personId?: string | null;
        aliases?: string[];
        emails?: string[];
        github?: string[];
        roles?: string[];
      };
      if (m.personId) nameByPersonId.set(m.personId, row.title);
      for (const e of m.emails ?? []) nameByEmail.set(e.toLowerCase(), row.title);
      const roles = new Set<string>(m.roles ?? []);
      let aff: string | undefined;
      if (m.personId) {
        for (const r of dtRolesByPerson.get(m.personId) ?? []) roles.add(r);
        aff = dtAffByPerson.get(m.personId);
      }
      for (const e of m.emails ?? []) {
        const el = e.toLowerCase();
        for (const r of dtRolesByEmail.get(el) ?? []) roles.add(r);
        if (!aff) aff = dtAffByEmail.get(el);
      }
      const list = [...roles];
      if (!list.length && !aff) continue;
      addKey(row.title, list, aff);
      for (const a of m.aliases ?? []) addKey(a, list, aff);
      for (const e of m.emails ?? []) addKey(e, list, aff);
      for (const g of m.github ?? []) addKey(g, list, aff);
    }
    for (const entry of dtRawLeadership) {
      const name =
        (entry.personId && nameByPersonId.get(entry.personId)) ||
        (entry.email && nameByEmail.get(entry.email)) ||
        entry.email ||
        entry.personId;
      if (!name) continue;
      const lk = `${entry.role}:${name.toLowerCase()}`;
      if (!seenLeadership.has(lk)) {
        seenLeadership.add(lk);
        leadership.push({ name, role: entry.role, ...(entry.email ? { email: entry.email } : {}) });
      }
    }

    // Pre-resolve exact document author strings once per snapshot so role filters hit by_author index.
    const exactAuthors: { author: string; roles: string[] }[] = [];
    for (const { author } of this.ctx.storage.sql
      .exec<{ author: string }>(
        "SELECT DISTINCT author FROM documents WHERE version=? AND author!=''",
        version,
      )
      .toArray()) {
      const found = new Set<string>();
      const checkAuthor = (k: string | undefined) => {
        if (!k) return;
        const hit = byKey.get(k.trim().toLowerCase());
        if (hit) for (const r of hit.roles) found.add(r);
      };
      checkAuthor(author);
      checkAuthor(mailAddress(author));
      checkAuthor(
        author
          .replace(/<[^>]*>\s*$/, "")
          .replace(/\s+via\s+.*$/i, "")
          .replace(/["']/g, "")
          .trim(),
      );
      if (found.size) exactAuthors.push({ author, roles: [...found] });
    }
    const hasMetadataRole =
      this.ctx.storage.sql
        .exec(
          `SELECT 1 FROM documents WHERE version=? AND instr(metadata, '"role":')>0 LIMIT 1`,
          version,
        )
        .toArray().length > 0;

    this.cachedRoles = { version, leadership, seedPeople, byKey, exactAuthors, hasMetadataRole };
    return this.cachedRoles;
  }
  private lookupRoles(version: string, author: string, metadata?: Record<string, unknown>) {
    const idx = this.roleIndex(version);
    const roles = new Set<string>();
    let affiliation: string | undefined;
    if (Array.isArray(metadata?.roles))
      for (const r of metadata.roles) if (typeof r === "string") roles.add(r);
    if (typeof metadata?.role === "string" && metadata.role)
      for (const r of roleTagsFromText(metadata.role)) roles.add(r);
    const check = (k: string | undefined) => {
      if (!k) return;
      const hit = idx.byKey.get(k.trim().toLowerCase());
      if (!hit) return;
      for (const r of hit.roles) roles.add(r);
      if (!affiliation && hit.affiliation) affiliation = hit.affiliation;
    };
    if (author) {
      check(author);
      check(mailAddress(author));
      const cleanName = author
        .replace(/<[^>]*>\s*$/, "")
        .replace(/\s+via\s+.*$/i, "")
        .replace(/["']/g, "")
        .trim();
      check(cleanName);
    }
    return { roles: [...roles], affiliation };
  }
  private attachRoles<
    T extends { kind: string; author?: string; title?: string; metadata?: Record<string, unknown> },
  >(version: string, item: T): T & { roles?: string[]; affiliation?: string } {
    if (!["threads", "issues", "pulls", "people"].includes(item.kind)) return item;
    const key = item.kind === "people" ? (item.title ?? "") : (item.author ?? "");
    const { roles, affiliation } = this.lookupRoles(version, key, item.metadata);
    return {
      ...item,
      ...(roles.length ? { roles } : {}),
      ...(affiliation ? { affiliation } : {}),
    };
  }
  private whereWithRole(version: string, filters: Filters, prefix = "") {
    const base = where(filters, prefix);
    if (!filters.role) return base;
    const needle = filters.role.trim().toLowerCase();
    const idx = this.roleIndex(version);
    const authors = idx.exactAuthors
      .filter((a) => a.roles.some((r) => r.toLowerCase().includes(needle)))
      .map((a) => a.author)
      .slice(0, 200);
    const titleKeys: string[] = [];
    for (const [k, v] of idx.byKey) {
      if (v.roles.some((r) => r.toLowerCase().includes(needle))) titleKeys.push(k);
    }
    const keys = titleKeys.slice(0, 200);
    const parts: string[] = [];
    const bindings: (string | number)[] = [...base.bindings];
    if (authors.length) {
      parts.push(`${prefix}author IN (${authors.map(() => "?").join(",")})`);
      bindings.push(...authors);
    }
    if (keys.length) {
      parts.push(
        `(${prefix}kind='people' AND lower(${prefix}title) IN (${keys.map(() => "?").join(",")}))`,
      );
      bindings.push(...keys);
    }
    if (idx.hasMetadataRole) {
      parts.push(`instr(lower(coalesce(json_extract(${prefix}metadata,'$.role'),'')), ?)>0`);
      bindings.push(needle);
    }
    parts.push(
      `(${prefix}labels != '[]' AND EXISTS (SELECT 1 FROM json_each(${prefix}labels) WHERE instr(lower(value), ?)>0))`,
    );
    bindings.push(needle);
    return {
      sql: `${base.sql} AND (${parts.join(" OR ")})`,
      bindings,
    };
  }
  /**
   * Paginated structured query. Pass `chars = 0` for catalogue reads to avoid
   * materializing document bodies in SQLite or over DO RPC; pass `chars > 0`
   * to slice text inside SQLite.
   */
  query(filters: Filters = {}, chars?: number) {
    this.ensurePublication();
    const version = this.active();
    if (!version) throw new Error("No published snapshot; inspect gather_status");
    const clause = this.whereWithRole(version, filters);
    const limit = Math.max(1, Math.min(200, filters.limit ?? 50));
    const offset = Math.max(0, Math.min(MAX_OFFSET, filters.offset ?? 0));
    const order = filters.sort === "recent" ? "date DESC, id DESC" : "date, id";
    if (chars !== undefined) {
      const cap = Math.max(0, Math.min(20_000, Math.floor(chars)));
      const textExpr =
        cap === 0
          ? "'' text, (length(text) > 0) partial"
          : "substr(text, 1, ?) text, (length(text) > ?) partial";
      const rows = this.ctx.storage.sql
        .exec<Stored & { partial: number }>(
          `SELECT version,id,kind,title,${textExpr},url,date,author,thread,replyTo,state,labels,metadata,hash
           FROM documents WHERE version=?${clause.sql} ORDER BY ${order} LIMIT ? OFFSET ?`,
          ...(cap === 0 ? [] : [cap, cap]),
          version,
          ...clause.bindings,
          limit + 1,
          offset,
        )
        .toArray();
      return {
        items: rows
          .slice(0, limit)
          .map((row) =>
            this.attachRoles(version, { ...unpack(row), partial: Boolean(row.partial) }),
          ),
        ...continuation(rows.length > limit, offset + limit),
        version,
      };
    }
    const rows = this.ctx.storage.sql
      .exec<Stored>(
        `SELECT * FROM documents WHERE version=?${clause.sql} ORDER BY ${order} LIMIT ? OFFSET ?`,
        version,
        ...clause.bindings,
        limit + 1,
        offset,
      )
      .toArray();
    return {
      items: rows.slice(0, limit).map((row) => this.attachRoles(version, unpack(row))),
      ...continuation(rows.length > limit, offset + limit),
      version,
    };
  }
  /**
   * Single-RPC case-insensitive literal substring search: computes total scanned
   * denominator, total match count, and bounded excerpts inside SQLite without
   * shipping full document bodies over DO RPC.
   */
  grep(pattern: string, filters: Filters = {}) {
    this.ensurePublication();
    const version = this.active();
    if (!version) throw new Error("No published snapshot; inspect gather_status");
    const base = this.whereWithRole(version, { ...filters, contains: undefined });
    const scanned = this.ctx.storage.sql
      .exec<{ n: number }>(
        `SELECT count(*) n FROM documents WHERE version=?${base.sql}`,
        version,
        ...base.bindings,
      )
      .one().n;
    const limit = Math.max(1, Math.min(200, filters.limit ?? 50));
    const offset = Math.max(0, Math.min(100_000, filters.offset ?? 0));
    const needle = pattern.toLowerCase();
    // Pre-filter short ASCII literals with SQLite LIKE (capped <=48 bytes to stay under DO SQLite's 50-byte LIKE limit).
    const ascii = needle.length > 0 && [...needle].every((ch) => ch.charCodeAt(0) < 128);
    const rawLike = ascii ? `%${needle.replace(/[\\%_]/g, "\\$&")}%` : undefined;
    const likeExpr = rawLike && rawLike.length <= 48 ? rawLike : undefined;
    const preSql = likeExpr ? " AND text LIKE ? ESCAPE '\\'" : "";
    const preBind = likeExpr ? [likeExpr] : [];
    const rows = this.ctx.storage.sql
      .exec<{ id: string; url: string; excerpt: string; hits: number }>(
        `SELECT id, url, substr(text, max(1, pos - 150), ?) excerpt, count(*) OVER() hits
         FROM (
           SELECT id, url, text, date, instr(lower(text), ?) pos
           FROM documents
           WHERE version=?${base.sql}${preSql}
         )
         WHERE pos > 0
         ORDER BY date, id
         LIMIT ? OFFSET ?`,
        needle.length + 450,
        needle,
        version,
        ...base.bindings,
        ...preBind,
        limit + 1,
        offset,
      )
      .toArray();
    const matches =
      rows.length > 0
        ? rows[0].hits
        : offset === 0
          ? 0
          : this.ctx.storage.sql
              .exec<{ n: number }>(
                `SELECT count(*) n FROM documents WHERE version=?${base.sql}${preSql} AND instr(lower(text), ?)>0`,
                version,
                ...base.bindings,
                ...preBind,
                needle,
              )
              .one().n;
    return {
      scanned,
      matches,
      version,
      ...continuation(rows.length > limit, offset + limit),
      items: rows.slice(0, limit).map(({ id, url, excerpt }) => ({
        id,
        url,
        excerpt,
      })),
    };
  }
  /**
   * Linear-time (RE2) regex scan over published records, advancing through
   * batches until `limit` matching records are collected or the byte/time
   * budget is hit. `nextOffset` resumes at the exact next unscanned record.
   */
  scan(pattern: string, ignoreCase: boolean, filters: Filters = {}) {
    let re: RE2JS;
    try {
      re = RE2JS.compile(pattern, RE2JS.MULTILINE | (ignoreCase ? RE2JS.CASE_INSENSITIVE : 0));
    } catch (error) {
      throw new Error(`Invalid regex: ${(error as Error).message}`);
    }
    this.ensurePublication();
    const version = this.active();
    if (!version) throw new Error("No published snapshot; inspect gather_status");
    const base = this.whereWithRole(version, { ...filters, contains: undefined });
    const offset = Math.max(0, Math.min(MAX_OFFSET, filters.offset ?? 0));
    const maxMatches = Math.max(1, Math.min(200, filters.limit ?? 50));
    const total = this.ctx.storage.sql
      .exec<{ n: number }>(
        `SELECT count(*) n FROM documents WHERE version=?${base.sql}`,
        version,
        ...base.bindings,
      )
      .one().n;
    const BATCH = 100;
    const MAX_BYTES = 8_000_000;
    const MAX_MS = 1_500;
    const startedAt = Date.now();
    const items = [];
    let scanned = 0,
      bytes = 0;
    scanLoop: while (
      offset + scanned < total &&
      items.length < maxMatches &&
      bytes < MAX_BYTES &&
      (scanned === 0 || Date.now() - startedAt < MAX_MS)
    ) {
      const rows = this.ctx.storage.sql
        .exec<Pick<Stored, "id" | "url" | "title" | "date" | "text">>(
          `SELECT id,url,title,date,text FROM documents WHERE version=?${base.sql} ORDER BY date,id LIMIT ? OFFSET ?`,
          version,
          ...base.bindings,
          BATCH,
          offset + scanned,
        )
        .toArray();
      if (!rows.length) break;
      for (const d of rows) {
        if (scanned > 0 && (bytes >= MAX_BYTES || Date.now() - startedAt >= MAX_MS)) break scanLoop;
        scanned++;
        bytes += d.text.length;
        const m = re.matcher(d.text);
        const hits: { line: number; text: string }[] = [];
        let line = 1,
          counted = 0;
        while (hits.length < 5 && m.find()) {
          const start = m.start();
          for (
            let i = d.text.indexOf("\n", counted);
            i !== -1 && i < start;
            i = d.text.indexOf("\n", i + 1)
          ) {
            line++;
            counted = i + 1;
          }
          const from = d.text.lastIndexOf("\n", start - 1) + 1;
          const end = d.text.indexOf("\n", m.end());
          hits.push({
            line,
            text: d.text.slice(from, Math.min(end < 0 ? d.text.length : end, from + 400)),
          });
        }
        if (hits.length) {
          items.push({
            id: d.id,
            url: d.url,
            title: d.title,
            date: d.date,
            hits,
          });
          if (items.length >= maxMatches) break scanLoop;
        }
      }
      if (rows.length < BATCH) break;
    }
    const next = offset + scanned;
    return {
      items,
      scanned,
      total,
      ...continuation(next < total, next),
      version,
    };
  }
  count(filters: Filters = {}) {
    this.ensurePublication();
    const version = this.active();
    if (!version) throw new Error("No published snapshot");
    const clause = this.whereWithRole(version, filters);
    return {
      count: this.ctx.storage.sql
        .exec<{ n: number }>(
          `SELECT count(*) n FROM documents WHERE version=?${clause.sql}`,
          version,
          ...clause.bindings,
        )
        .one().n,
      version,
    };
  }
  get(id: string, byUrl = false) {
    this.ensurePublication();
    const version = this.active() ?? "";
    const row = this.ctx.storage.sql
      .exec<Stored>(
        `SELECT * FROM documents WHERE version=? AND ${byUrl ? "url" : "id"}=? LIMIT 1`,
        version,
        id,
      )
      .toArray()[0];
    return row ? this.attachRoles(version, { ...unpack(row), version: row.version }) : null;
  }
  getBatch(ids: string[]) {
    this.ensurePublication();
    const version = this.active();
    if (!version) throw new Error("No published snapshot; inspect gather_status");
    const unique = [...new Set(ids)].slice(0, 20);
    if (!unique.length) return [];
    const placeholders = unique.map(() => "?").join(",");
    return this.ctx.storage.sql
      .exec<Stored>(
        `SELECT * FROM documents WHERE version=? AND id IN (${placeholders})`,
        version,
        ...unique,
      )
      .toArray()
      .map((row) => ({ ...unpack(row), version: row.version }));
  }
  labels(filters: Filters = {}) {
    this.ensurePublication();
    const version = this.active();
    if (!version) throw new Error("No published snapshot; inspect gather_status");
    const clause = where({ ...filters, kind: "issues" });
    const limit = Math.max(1, Math.min(200, filters.limit ?? 100));
    const offset = Math.max(0, Math.min(MAX_OFFSET, filters.offset ?? 0));
    const rows = this.ctx.storage.sql
      .exec<{ label: string; count: number }>(
        `SELECT j.value label, count(*) count
         FROM documents, json_each(documents.labels) j
         WHERE documents.version=?${clause.sql}
         GROUP BY j.value
         ORDER BY count DESC, label ASC
         LIMIT ? OFFSET ?`,
        version,
        ...clause.bindings,
        limit + 1,
        offset,
      )
      .toArray();
    return {
      labels: rows.slice(0, limit),
      ...continuation(rows.length > limit, offset + limit),
      version,
    };
  }
  threads(filters: Filters = {}) {
    this.ensurePublication();
    const version = this.active();
    if (!version) throw new Error("No published snapshot; inspect gather_status");
    const clause = this.whereWithRole(version, { ...filters, kind: "threads" });
    const limit = Math.max(1, Math.min(200, filters.limit ?? 50));
    const offset = Math.max(0, Math.min(MAX_OFFSET, filters.offset ?? 0));
    const minMessages = Math.max(1, Math.min(10_000, filters.min_messages ?? 1));
    const orderBy =
      filters.sort === "oldest"
        ? "firstDate ASC, threadKey ASC"
        : filters.sort === "messages"
          ? "messages DESC, lastDate DESC, threadKey ASC"
          : filters.sort === "participants"
            ? "participants DESC, lastDate DESC, threadKey ASC"
            : "lastDate DESC, threadKey DESC";
    const rows = this.ctx.storage.sql
      .exec<{
        threadKey: string;
        firstMeta: string;
        messages: number;
        participants: number;
        firstDate: string;
        lastDate: string;
      }>(
        `SELECT
           CASE WHEN thread != '' THEN thread ELSE id END AS threadKey,
           min((CASE WHEN date != '' THEN date ELSE '9999' END) || char(0) || id || char(0) || url || char(0) || title) AS firstMeta,
           count(*) AS messages,
           count(DISTINCT CASE WHEN author != '' THEN author END) AS participants,
           min(date) AS firstDate,
           max(date) AS lastDate
         FROM documents
         WHERE version=?${clause.sql}
         GROUP BY threadKey
         HAVING count(*) >= ?
         ORDER BY ${orderBy}
         LIMIT ? OFFSET ?`,
        version,
        ...clause.bindings,
        minMessages,
        limit + 1,
        offset,
      )
      .toArray();
    return {
      items: rows.slice(0, limit).map((r) => {
        const [, firstId = "", url = "", ...subjectParts] = r.firstMeta.split("\0");
        return {
          thread: r.threadKey,
          subject: subjectParts.join("\0"),
          messages: r.messages,
          participants: r.participants,
          firstDate: r.firstDate,
          lastDate: r.lastDate,
          firstId,
          url,
        };
      }),
      ...continuation(rows.length > limit, offset + limit),
      version,
    };
  }
  /**
   * Return the full transitive reply sub-thread (or entire thread when passed a thread key,
   * include_thread=true, or when an older seeded snapshot lacks replyTo edges), chronologically.
   */
  replies(messageId: string, filters: Filters = {}) {
    this.ensurePublication();
    const version = this.active();
    if (!version) throw new Error("No published snapshot; inspect gather_status");
    const limit = Math.max(1, Math.min(100, filters.limit ?? 20));
    const offset = Math.max(0, Math.min(MAX_OFFSET, filters.offset ?? 0));
    const BODY_CAP = 4000;
    const raw = messageId.trim();

    // Resolve anchor by exact id, suffix '/<raw>' (avoids SQLite's 50-byte LIKE cap), metadata.messageId, or thread key.
    let anchor = this.ctx.storage.sql
      .exec<Stored>(
        `SELECT * FROM documents WHERE version=? AND (id=? OR (kind='threads' AND (substr(id, -length(?) - 1) = '/' || ? OR json_extract(metadata,'$.messageId')=?))) LIMIT 1`,
        version,
        raw,
        raw,
        raw,
        raw,
      )
      .toArray()[0];
    let passedThread = false;
    let threadKey = anchor ? anchor.thread || anchor.id : "";
    if (!anchor) {
      const byThread = this.ctx.storage.sql
        .exec<Stored>(
          "SELECT * FROM documents WHERE version=? AND kind='threads' AND thread=? ORDER BY date ASC, id ASC LIMIT 1",
          version,
          raw,
        )
        .toArray()[0];
      if (byThread) {
        anchor = byThread;
        threadKey = raw;
        passedThread = true;
      }
    }
    if (!anchor) {
      return {
        items: [],
        total: 0,
        threadMessages: 0,
        mode: "not_found" as const,
        ...continuation(false, 0),
        version,
      };
    }

    const threadRows = this.ctx.storage.sql
      .exec<Stored>(
        `SELECT * FROM documents WHERE version=? AND kind='threads' AND (thread=? OR id=?) ORDER BY date ASC, id ASC`,
        version,
        threadKey,
        threadKey,
      )
      .toArray();
    const unpacked = threadRows.map(unpack);
    const idForKey = new Map<string, string>();
    for (const d of unpacked) {
      idForKey.set(d.id, d.id);
      const slash = d.id.lastIndexOf("/");
      if (slash > 0) idForKey.set(d.id.slice(slash + 1), d.id);
      const mid = typeof d.metadata.messageId === "string" ? d.metadata.messageId : "";
      if (mid) idForKey.set(mid, d.id);
    }
    const children = new Map<string, string[]>();
    let edgeCount = 0;
    for (const d of unpacked) {
      if (!d.replyTo) continue;
      const parent = idForKey.get(d.replyTo) ?? d.replyTo;
      if (parent === d.id) continue;
      edgeCount++;
      const list = children.get(parent);
      if (list) list.push(d.id);
      else children.set(parent, [d.id]);
    }

    const wholeThread = Boolean(passedThread || filters.include_thread || edgeCount === 0);
    let selected: typeof unpacked;
    let mode: "reply_tree" | "whole_thread";
    if (wholeThread) {
      selected = unpacked;
      mode = "whole_thread";
    } else {
      const visited = new Set<string>();
      const queue = [anchor.id];
      const anchorMid =
        typeof JSON.parse(anchor.metadata).messageId === "string"
          ? (JSON.parse(anchor.metadata).messageId as string)
          : "";
      if (anchorMid && anchorMid !== anchor.id) queue.push(anchorMid);
      while (queue.length) {
        const cur = queue.shift()!;
        for (const childId of children.get(cur) ?? []) {
          if (!visited.has(childId) && childId !== anchor.id) {
            visited.add(childId);
            queue.push(childId);
          }
        }
      }
      selected = unpacked.filter((d) => visited.has(d.id));
      mode = "reply_tree";
    }

    if (filters.role) {
      const needle = filters.role.trim().toLowerCase();
      selected = selected.filter((d) =>
        this.lookupRoles(version, d.author, d.metadata).roles.some((r) =>
          r.toLowerCase().includes(needle),
        ),
      );
    }
    if (filters.author) {
      const needle = filters.author.trim().toLowerCase();
      selected = selected.filter((d) => d.author.toLowerCase().includes(needle));
    }
    if (filters.since) selected = selected.filter((d) => d.date >= filters.since!);
    if (filters.until) {
      const u = filters.until.slice(0, 10) + "T23:59:59.999Z";
      selected = selected.filter((d) => d.date <= u);
    }

    const page = selected.slice(offset, offset + limit).map((d) => {
      const truncated = d.text.length > BODY_CAP;
      return this.attachRoles(version, {
        ...d,
        text: truncated ? d.text.slice(0, BODY_CAP) : d.text,
        partial: truncated,
      });
    });
    const anchorInfo = this.attachRoles(version, unpack(anchor));
    return {
      anchor: {
        id: anchorInfo.id,
        title: anchorInfo.title,
        author: anchorInfo.author,
        date: anchorInfo.date,
        url: anchorInfo.url,
        ...(anchorInfo.roles ? { roles: anchorInfo.roles } : {}),
        ...(anchorInfo.affiliation ? { affiliation: anchorInfo.affiliation } : {}),
      },
      thread: threadKey,
      mode,
      total: selected.length,
      threadMessages: unpacked.length,
      items: page,
      ...continuation(offset + limit < selected.length, offset + limit),
      version,
    };
  }
  /** Consolidated people catalogue (supports both gathered people records and seeded digests/people.md). */
  people(filters: Filters = {}) {
    this.ensurePublication();
    const version = this.active();
    if (!version) throw new Error("No published snapshot; inspect gather_status");
    const limit = Math.max(1, Math.min(200, filters.limit ?? 50));
    const offset = Math.max(0, Math.min(MAX_OFFSET, filters.offset ?? 0));
    const hasNative =
      this.ctx.storage.sql
        .exec<{ n: number }>(
          "SELECT count(*) n FROM documents WHERE version=? AND kind='people'",
          version,
        )
        .one().n > 0;
    if (hasNative) {
      const clause = this.whereWithRole(version, { ...filters, kind: "people" });
      const rows = this.ctx.storage.sql
        .exec<Stored>(
          `SELECT version,id,kind,title,'' text,url,date,author,thread,replyTo,state,labels,metadata,hash
           FROM documents WHERE version=?${clause.sql}`,
          version,
          ...clause.bindings,
        )
        .toArray()
        .map((row) => {
          const item = this.attachRoles(version, unpack(row));
          const { text: _t, ...rest } = item;
          const m = rest.metadata as {
            automated?: boolean;
            emails?: string[];
            aliases?: string[];
            records?: number;
          };
          const automated =
            Boolean(m.automated) || isAutomatedIdentity(rest.title, m.emails, m.aliases);
          const records = typeof m.records === "number" ? m.records : 0;
          return { item: rest, automated, records };
        });
      rows.sort(
        (a, b) =>
          Number(a.automated) - Number(b.automated) ||
          b.records - a.records ||
          a.item.title.localeCompare(b.item.title),
      );
      return {
        items: rows.slice(offset, offset + limit).map((r) => r.item),
        ...continuation(offset + limit < rows.length, offset + limit),
        version,
      };
    }
    const idx = this.roleIndex(version);
    if (!idx.seedPeople.length) {
      return {
        items: [],
        ...continuation(false, 0),
        version,
        reason: "no_people_records" as const,
        note: "This corpus has no consolidated people records; filter by author instead.",
      };
    }
    let rows = idx.seedPeople;
    if (filters.contains) {
      const q = filters.contains.trim().toLowerCase();
      rows = rows.filter(
        (p) =>
          p.name.toLowerCase().includes(q) ||
          (p.email?.toLowerCase().includes(q) ?? false) ||
          (p.affiliation?.toLowerCase().includes(q) ?? false) ||
          (p.documents?.toLowerCase().includes(q) ?? false),
      );
    }
    if (filters.role) {
      const q = filters.role.trim().toLowerCase();
      rows = rows.filter((p) => p.roles.some((r) => r.toLowerCase().includes(q)));
    }
    rows = [...rows].sort(
      (a, b) =>
        Number(isAutomatedIdentity(a.name, a.email ? [a.email] : [])) -
        Number(isAutomatedIdentity(b.name, b.email ? [b.email] : [])),
    );
    const page = rows.slice(offset, offset + limit).map((p) => ({
      id: `people/${p.name.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`,
      kind: "people",
      title: p.name,
      roles: p.roles,
      ...(p.affiliation ? { affiliation: p.affiliation } : {}),
      ...(p.email ? { email: p.email } : {}),
      ...(p.documents ? { documents: p.documents } : {}),
    }));
    return {
      items: page,
      ...continuation(offset + limit < rows.length, offset + limit),
      version,
      source: "digests/people",
    };
  }
  search(query: string, filters: Filters = {}, chars = 1200) {
    this.ensurePublication();
    const version = this.active();
    if (!version) throw new Error("No published snapshot; inspect gather_status");
    const rawTokens = query.match(/[\p{L}\p{N}_]+/gu)?.slice(0, 30) ?? [];
    if (!rawTokens.length) return { items: [], mode: "lexical" };
    const meaningful = rawTokens.filter((t) => !SEARCH_STOP_WORDS.has(t.toLowerCase()));
    const tokens = meaningful.length ? meaningful : rawTokens;
    const clause = this.whereWithRole(version, filters, "documents.");
    const limit = Math.min(100, filters.limit ?? 20);
    const pool = Math.min(200, Math.max(limit * 3, 40));
    const cap = Math.max(0, Math.min(20_000, Math.floor(chars)));
    const textExpr =
      cap === 0
        ? "'' text, (length(documents.text) > 0) partial"
        : "substr(documents.text, 1, ?) text, (length(documents.text) > ?) partial";
    const runFts = (expr: string, maxRows: number) =>
      this.ctx.storage.sql
        .exec<Stored & { score: number; partial: number }>(
          `SELECT documents.version,documents.id,documents.kind,documents.title,${textExpr},documents.url,documents.date,documents.author,documents.thread,documents.replyTo,documents.state,documents.labels,documents.metadata,documents.hash,bm25(search, 0, 0, 5.0, 1.0) score
           FROM search JOIN documents USING(version,id)
           WHERE search MATCH ? AND documents.version=?${clause.sql} ORDER BY score LIMIT ?`,
          ...(cap === 0 ? [] : [cap, cap]),
          expr,
          version,
          ...clause.bindings,
          maxRows,
        )
        .toArray();
    // Prefer documents matching all tokens; fall back to OR sorted by distinct term coverage then BM25.
    const andRows = runFts(tokens.map((t) => `"${t}"`).join(" AND "), pool);
    const andIds = new Set(andRows.map((r) => r.id));
    const rows = [...andRows];
    if (tokens.length > 1 && rows.length < pool) {
      const lowerTokens = [...new Set(tokens.map((t) => t.toLowerCase()))];
      const orRows = runFts(tokens.map((t) => `"${t}"`).join(" OR "), Math.min(200, pool * 2))
        .filter((r) => !andIds.has(r.id))
        .map((r) => {
          const hay = `${r.title}\n${r.text}`.toLowerCase();
          let matched = 0;
          for (const tok of lowerTokens) if (hay.includes(tok)) matched++;
          return { row: r, matched };
        })
        .sort((a, b) => b.matched - a.matched || a.row.score - b.row.score);
      for (const { row } of orRows) {
        rows.push(row);
        if (rows.length >= pool) break;
      }
    }
    type SearchItem = ReturnType<typeof unpack> & {
      roles?: string[];
      affiliation?: string;
      score: number;
      partial: boolean;
      threadHits?: number;
      allTerms?: boolean;
    };
    const byGroup = new Map<string, { item: SearchItem; count: number }>();
    const items: SearchItem[] = [];
    for (const row of rows) {
      const key = searchGroupKey(row, filters);
      const existing = byGroup.get(key);
      if (existing) {
        if (row.kind !== "drafts") {
          existing.count++;
          existing.item.threadHits = existing.count;
        }
        continue;
      }
      if (items.length >= limit) continue;
      const item: SearchItem = this.attachRoles(version, {
        ...unpack(row),
        score: -row.score,
        partial: Boolean(row.partial),
        ...(andIds.has(row.id) ? { allTerms: true } : {}),
      });
      byGroup.set(key, { item, count: 1 });
      items.push(item);
    }
    return {
      items,
      mode: "lexical",
      exhaustive: false,
    };
  }
  private indexingStats(version: string | undefined) {
    if (!version) return { indexed: 0, eligible: 0 };
    const docs = this.ctx.storage.sql
      .exec<{ n: number }>("SELECT count(*) n FROM documents WHERE version=?", version)
      .one().n;
    const vecs = this.ctx.storage.sql
      .exec<{ n: number }>("SELECT count(*) n FROM vectors WHERE complete=1")
      .one().n;
    if (
      this.cachedIndexing &&
      this.cachedIndexing.version === version &&
      this.cachedIndexing.docs === docs &&
      this.cachedIndexing.vecs === vecs
    )
      return {
        indexed: this.cachedIndexing.indexed,
        eligible: this.cachedIndexing.eligible,
      };
    const row = this.ctx.storage.sql
      .exec<{ eligible: number; done: number }>(
        `SELECT count(*) eligible,
                coalesce(sum(EXISTS (SELECT 1 FROM vectors v WHERE v.id=d.id AND v.hash=d.hash AND v.complete=1)), 0) done
         FROM documents d
         WHERE d.version=? AND d.kind NOT IN (${SKIP_KINDS_SQL})`,
        version,
      )
      .one();
    this.cachedIndexing = {
      version,
      docs,
      vecs,
      indexed: row.done,
      eligible: row.eligible,
    };
    return { indexed: row.done, eligible: row.eligible };
  }
  /**
   * Single-RPC batch resolution for Vectorize hits with optional hybrid Reciprocal Rank Fusion
   * (RRF) against pre-filtered SQLite FTS5. Collapses duplicate chunks, draft revisions, and
   * multi-hit threads/issues into one row per thread (`threadHits`).
   */
  resolveChunks(hits: ChunkHit[], filters: Filters = {}, lexicalQuery?: string) {
    this.ensurePublication();
    const version = this.active();
    if (!version) throw new Error("No published snapshot; inspect gather_status");
    const indexing = this.indexingStats(version);
    const limit = Math.max(1, Math.min(50, filters.limit ?? 20));
    const capped = hits.slice(0, 50);
    const uniqueIds = [...new Set(capped.map((h) => h.id))];
    type ChunkRow = Pick<
      Stored,
      "id" | "url" | "title" | "date" | "author" | "kind" | "thread" | "hash" | "text" | "metadata"
    >;
    const byId = new Map<string, ChunkRow>();
    if (uniqueIds.length) {
      const clause = this.whereWithRole(version, filters);
      const placeholders = uniqueIds.map(() => "?").join(",");
      for (const row of this.ctx.storage.sql
        .exec<ChunkRow>(
          `SELECT id,url,title,date,author,kind,thread,hash,text,metadata FROM documents WHERE version=? AND id IN (${placeholders})${clause.sql}`,
          version,
          ...uniqueIds,
          ...clause.bindings,
        )
        .toArray()) {
        byId.set(row.id, row);
      }
    }
    type ResolvedItem = {
      id: string;
      url: string;
      title: string;
      date: string;
      author: string;
      roles?: string[];
      affiliation?: string;
      kind: string;
      thread?: string;
      score: number;
      startLine?: number;
      endLine?: number;
      text: string;
      partial?: boolean;
      threadHits?: number;
    };
    const semById = new Map<string, ResolvedItem>();
    for (const hit of capped) {
      const row = byId.get(hit.id);
      if (!row || row.hash !== hit.hash || semById.has(row.id)) continue;
      const startLine = Math.max(1, Math.floor(hit.startLine || 1));
      const endLine = Math.max(startLine, Math.floor(hit.endLine || startLine));
      const win = windowText(row.text, startLine, endLine - startLine + 1);
      const meta = row.metadata ? (JSON.parse(row.metadata) as Record<string, unknown>) : undefined;
      const { roles, affiliation } = ["threads", "issues", "pulls", "people"].includes(row.kind)
        ? this.lookupRoles(version, row.author, meta)
        : { roles: [], affiliation: undefined };
      semById.set(row.id, {
        id: row.id,
        url: row.url,
        title: row.title,
        date: row.date,
        author: row.author,
        ...(roles.length ? { roles } : {}),
        ...(affiliation ? { affiliation } : {}),
        kind: row.kind,
        ...(row.thread ? { thread: row.thread } : {}),
        score: hit.score,
        startLine: win.start,
        endLine: win.end,
        text: win.text.length > 1000 ? win.text.slice(0, 1000) : win.text,
      });
    }
    const semList = [...semById.values()];
    const semanticCount = semList.length;

    // Optional hybrid fusion with SQLite FTS5 (runs pre-filtered by role/author/person in SQL).
    const lexItems = lexicalQuery
      ? this.search(
          lexicalQuery,
          { ...filters, limit: Math.min(50, Math.max(limit * 2, 20)) },
          1000,
        ).items
      : [];

    const RRF_K = 60;
    type Entry = {
      item: ResolvedItem;
      semRrf: number;
      lexRrf: number;
      docIds: Set<string>;
      extraHits: number;
    };
    const byGroup = new Map<string, Entry>();
    const mergeHit = (
      source: "sem" | "lex",
      item: ResolvedItem,
      rank: number,
      weight: number,
      preferContent: boolean,
      extraThreadHits = 0,
    ) => {
      const key = searchGroupKey(item, filters);
      const add = weight / (RRF_K + rank);
      const cur = byGroup.get(key);
      if (!cur) {
        byGroup.set(key, {
          item: { ...item },
          semRrf: source === "sem" ? add : 0,
          lexRrf: source === "lex" ? add : 0,
          docIds: new Set([item.id]),
          extraHits: extraThreadHits,
        });
        return;
      }
      // Each group contributes at most once per ranking list (best rank), so multi-revision drafts
      // and long threads cannot multiply their own RRF score.
      if (source === "sem" && cur.semRrf === 0) cur.semRrf = add;
      if (source === "lex" && cur.lexRrf === 0) cur.lexRrf = add;
      cur.docIds.add(item.id);
      cur.extraHits = Math.max(cur.extraHits, extraThreadHits);
      if (preferContent && cur.item.startLine === undefined && item.startLine !== undefined) {
        cur.item = { ...item };
      }
    };

    semList.forEach((item, idx) => mergeHit("sem", item, idx + 1, 1, true));
    lexItems.forEach((raw, idx) => {
      const item: ResolvedItem = {
        id: raw.id,
        url: raw.url,
        title: raw.title,
        date: raw.date,
        author: raw.author,
        ...(raw.roles?.length ? { roles: raw.roles } : {}),
        ...(raw.affiliation ? { affiliation: raw.affiliation } : {}),
        kind: raw.kind,
        ...(raw.thread ? { thread: raw.thread } : {}),
        score: raw.score,
        text: raw.text,
        ...(raw.partial ? { partial: true } : {}),
      };
      // Weight exact all-term lexical matches above partial OR matches so keyword-exact docs aren't drowned by noise.
      const weight = raw.allTerms ? 2 : 0.75;
      mergeHit("lex", item, idx + 1, weight, false, Math.max(0, (raw.threadHits ?? 1) - 1));
    });

    const ranked = [...byGroup.values()]
      .sort((a, b) => b.semRrf + b.lexRrf - (a.semRrf + a.lexRrf) || b.item.score - a.item.score)
      .slice(0, limit)
      .map((entry) => {
        const totalHits = entry.docIds.size + entry.extraHits;
        const rrf = entry.semRrf + entry.lexRrf;
        return {
          ...entry.item,
          score: Number(rrf.toFixed(6)),
          ...(entry.item.kind !== "drafts" && totalHits > 1 ? { threadHits: totalHits } : {}),
        };
      });

    return { items: ranked, semanticCount, version, ...indexing };
  }
  async kickIndex() {
    if (!this.env.VECTORS) return false;
    const job = await this.ctx.storage.get<Job>("job");
    if (job?.state === "running") return false;
    this.ensurePublication();
    const version = this.active();
    if (!version) return false;
    const remaining = this.ctx.storage.sql
      .exec<{ n: number }>(
        `SELECT count(*) n FROM documents d
         WHERE d.version=? AND d.kind NOT IN (${SKIP_KINDS_SQL})
           AND NOT EXISTS (
             SELECT 1 FROM vectors v WHERE v.id=d.id AND v.hash=d.hash AND (v.complete=1 OR v.complete<=-3)
           )`,
        version,
      )
      .one().n;
    if (!remaining) return false;
    await this.ctx.storage.setAlarm(Date.now() + 250);
    return true;
  }
  overview() {
    this.ensurePublication();
    const version = this.active();
    const leadership = version ? this.roleIndex(version).leadership : [];
    return {
      version,
      ...(leadership.length ? { leadership } : {}),
      coverage: this.ctx.storage.sql
        .exec(
          "SELECT kind,count(*) documents,min(date) earliest,max(date) latest FROM documents WHERE version=? GROUP BY kind",
          version ?? "",
        )
        .toArray(),
      indexing: this.indexingStats(version),
      warning:
        "Coverage is gathered material only; missing records are not evidence of no discussion.",
    };
  }
  async stats() {
    this.ensurePublication();
    const pub = this.ctx.storage.sql
      .exec<{ version: string; published: string }>(
        "SELECT version, published FROM publication LIMIT 1",
      )
      .toArray()[0];
    const version = pub?.version;
    const documents = version
      ? this.ctx.storage.sql
          .exec<{ n: number }>("SELECT count(*) n FROM documents WHERE version=?", version)
          .one().n
      : 0;
    const indexing = this.indexingStats(version);
    const job = await this.ctx.storage.get<Job>("job");
    return {
      version: version ?? null,
      published: pub?.published ?? null,
      dbBytes: this.ctx.storage.sql.databaseSize,
      documents,
      indexing,
      jobState: job?.state ?? null,
      jobFinished: job?.finished ?? null,
    };
  }
}
