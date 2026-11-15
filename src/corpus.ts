import { DurableObject } from "cloudflare:workers";
import { Effect, Schema, Semaphore } from "effect";
import {
  CorpusConfig,
  attempt,
  hash,
  type Document,
  type Filters,
  type Job,
  type Task,
  type Json,
} from "./domain";
import type { Env } from "./env";
import { sharedFetch } from "./fetch";
import { initialTasks, processTask, Upstream } from "./sources";
import { fetchMail } from "./mail";
import { indexDocument } from "./embeddings";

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
    clauses.push(`${prefix}date<?`);
    bindings.push(filters.until.slice(0, 10) + "T23:59:59.999Z");
  }
  if (filters.label) {
    clauses.push(
      `EXISTS (SELECT 1 FROM json_each(${prefix}labels) WHERE value=?)`,
    );
    bindings.push(filters.label);
  }
  return {
    sql: clauses.length ? " AND " + clauses.join(" AND ") : "",
    bindings,
  };
}

export class Corpus extends DurableObject<Env> {
  private writer = Semaphore.makeUnsafe(1);
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS documents (
      version TEXT, id TEXT, kind TEXT, title TEXT, text TEXT, url TEXT, date TEXT,
      author TEXT, thread TEXT, replyTo TEXT, state TEXT, labels TEXT, metadata TEXT, hash TEXT,
      PRIMARY KEY(version,id))`);
    ctx.storage.sql.exec(
      "CREATE INDEX IF NOT EXISTS by_kind_date ON documents(version,kind,date)",
    );
    ctx.storage.sql.exec(
      "CREATE INDEX IF NOT EXISTS by_url ON documents(version,url)",
    );
    ctx.storage.sql.exec(
      "CREATE VIRTUAL TABLE IF NOT EXISTS search USING fts5(version UNINDEXED,id UNINDEXED,title,text)",
    );
    ctx.storage.sql.exec(
      "CREATE TABLE IF NOT EXISTS tasks (id INTEGER PRIMARY KEY, job TEXT, task TEXT, done INTEGER DEFAULT 0, UNIQUE(job,task))",
    );
    ctx.storage.sql.exec(
      "CREATE INDEX IF NOT EXISTS pending_tasks ON tasks(job,done,id)",
    );
    ctx.storage.sql.exec(
      "CREATE TABLE IF NOT EXISTS registry (name TEXT PRIMARY KEY, config TEXT)",
    );
    ctx.storage.sql.exec(
      "CREATE TABLE IF NOT EXISTS quota (day TEXT PRIMARY KEY, used INTEGER)",
    );
    ctx.storage.sql.exec(
      "CREATE TABLE IF NOT EXISTS indexed (id TEXT, hash TEXT, size INTEGER, corpus TEXT, PRIMARY KEY(id,hash))",
    );
  }
  reserveExecution(limit: number) {
    const day = new Date().toISOString().slice(0, 10);
    const rows = this.ctx.storage.sql
      .exec<{ used: number }>(
        "INSERT INTO quota VALUES (?,1) ON CONFLICT(day) DO UPDATE SET used=used+1 WHERE used < ? RETURNING used",
        day,
        limit,
      )
      .toArray();
    this.ctx.storage.sql.exec("DELETE FROM quota WHERE day<?", day);
    return rows.length > 0;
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
    const value = Schema.decodeUnknownSync(CorpusConfig)(config);
    this.ctx.storage.sql.exec(
      "INSERT OR REPLACE INTO registry VALUES (?,?)",
      value.name,
      JSON.stringify(value),
    );
  }
  list() {
    return this.ctx.storage.sql
      .exec<{ name: string; config: string }>(
        "SELECT * FROM registry ORDER BY name",
      )
      .toArray()
      .map((r) => ({ name: r.name, config: JSON.parse(r.config) }));
  }
  async start(input: unknown) {
    return Effect.runPromise(
      this.writer.withPermits(1)(attempt(() => this.startJob(input))),
    );
  }
  private async startJob(input: unknown) {
    let config = Schema.decodeUnknownSync(CorpusConfig)(input);
    if (
      !config.group &&
      !config.lists?.length &&
      !config.repos?.length &&
      !config.drafts?.length &&
      !config.rfcs?.length &&
      !["rfcs", "groups"].includes(config.name)
    )
      config = { ...config, group: config.name };
    const running = await this.ctx.storage.get<Job>("job");
    if (running?.state === "running") return { ...running, joined: true };
    this.ensurePublication();
    const job: Job = {
      id: crypto.randomUUID(),
      config,
      state: "running",
      started: new Date().toISOString(),
      completed: 0,
    };
    const tasks = initialTasks(config);
    if (!tasks.length) throw new Error("No sources configured");
    this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec("DELETE FROM tasks");
      this.ctx.storage.sql.exec(
        "DELETE FROM documents WHERE version != ?",
        this.active() ?? "",
      );
      this.ctx.storage.sql.exec(
        "DELETE FROM search WHERE version != ?",
        this.active() ?? "",
      );
      for (const task of tasks) this.enqueue(job.id, task);
    });
    await this.ctx.storage.put("job", job);
    await this.ctx.storage.setAlarm(Date.now() + 1);
    return job;
  }
  private enqueue(job: string, task: Task) {
    this.ctx.storage.sql.exec(
      "INSERT OR IGNORE INTO tasks(job,task) VALUES (?,?)",
      job,
      JSON.stringify(task),
    );
  }
  async status() {
    this.ensurePublication();
    return {
      job: await this.ctx.storage.get<Job>("job"),
      publication: this.ctx.storage.sql
        .exec("SELECT * FROM publication")
        .toArray(),
      pending: this.ctx.storage.sql
        .exec<{ n: number }>("SELECT count(*) n FROM tasks WHERE done=0")
        .one().n,
    };
  }
  async stop() {
    const job = await this.ctx.storage.get<Job>("job");
    if (job?.state === "running")
      await this.ctx.storage.put("job", {
        ...job,
        state: "cancelled",
        finished: new Date().toISOString(),
      });
    await this.ctx.storage.deleteAlarm();
    return this.status();
  }
  async alarm() {
    return Effect.runPromise(
      this.writer.withPermits(1)(attempt(() => this.tick())),
    );
  }
  private async tick() {
    const job = await this.ctx.storage.get<Job>("job");
    if (!job || job.state !== "running") {
      if (this.env.VECTORS && job) {
        this.ensurePublication();
        const stale = this.ctx.storage.sql
          .exec<{ id: string; hash: string; size: number; corpus: string }>(
            "SELECT * FROM indexed WHERE NOT EXISTS (SELECT 1 FROM documents d WHERE d.version=? AND d.id=indexed.id AND d.hash=indexed.hash) LIMIT 1",
            this.active() ?? "",
          )
          .toArray()[0];
        if (stale) {
          const ids = [];
          for (let offset = 0; offset < stale.size; offset += 900)
            ids.push(
              await hash(`${stale.corpus}:${stale.id}:${stale.hash}:${offset}`),
            );
          for (let start = 0; start < ids.length; start += 1000)
            await this.env.VECTORS.deleteByIds(ids.slice(start, start + 1000));
          this.ctx.storage.sql.exec(
            "DELETE FROM indexed WHERE id=? AND hash=?",
            stale.id,
            stale.hash,
          );
          await this.ctx.storage.setAlarm(Date.now() + 1000);
        }
      }
      return;
    }
    const next = this.ctx.storage.sql
      .exec<{ id: number; task: string }>(
        "SELECT id,task FROM tasks WHERE job=? AND done=0 ORDER BY id LIMIT 1",
        job.id,
      )
      .toArray()[0];
    try {
      if (!next) {
        const staged = this.ctx.storage.sql
          .exec<{ n: number }>(
            "SELECT count(*) n FROM documents WHERE version=?",
            job.id,
          )
          .one().n;
        if (!staged && this.active())
          throw new Error(
            "Refresh produced no documents; kept the old snapshot",
          );
        this.ctx.storage.transactionSync(() => {
          this.ensurePublication();
          this.ctx.storage.sql.exec("DELETE FROM publication");
          this.ctx.storage.sql.exec(
            "INSERT INTO publication VALUES (?,?)",
            job.id,
            new Date().toISOString(),
          );
          this.ctx.storage.sql.exec(
            "DELETE FROM search WHERE version != ?",
            job.id,
          );
          this.ctx.storage.sql.exec(
            "DELETE FROM documents WHERE version != ?",
            job.id,
          );
        });
        await this.ctx.storage.put("job", {
          ...job,
          state: "done",
          finished: new Date().toISOString(),
        });
        if (this.env.VECTORS)
          await this.ctx.storage.setAlarm(Date.now() + 1000);
        return;
      }
      const task: Task = JSON.parse(next.task);
      const result =
        task.type === "mail"
          ? await fetchMail(task, this.env)
          : await Effect.runPromise(
              processTask(task).pipe(
                Effect.provideService(Upstream, {
                  get: (url, accept, ttl) =>
                    attempt(() => sharedFetch(this.env, url, accept, ttl)),
                }),
              ),
            );
      const docs = await Promise.all(
        result.docs.map(async (d) => ({ ...d, hash: await hash(d.text) })),
      );
      for (const d of docs) {
        if (new TextEncoder().encode(JSON.stringify(d)).byteLength > 1_900_000)
          throw new Error(
            `Document ${d.id} exceeds SQLite row limit; narrow the source`,
          );
        const indexed = this.ctx.storage.sql
          .exec("SELECT 1 FROM indexed WHERE id=? AND hash=?", d.id, d.hash)
          .toArray().length;
        if (
          !indexed &&
          this.env.EMBEDDINGS === "on" &&
          this.env.AI &&
          this.env.VECTORS
        ) {
          await indexDocument(this.env, job.config.name, d.id, d.text, d.hash);
          this.ctx.storage.sql.exec(
            "INSERT OR REPLACE INTO indexed VALUES (?,?,?,?)",
            d.id,
            d.hash,
            d.text.length,
            job.config.name,
          );
        }
      }
      const current = await this.ctx.storage.get<Job>("job");
      if (current?.id !== job.id || current.state !== "running") return;
      this.ctx.storage.transactionSync(() => {
        for (const d of docs) {
          this.ctx.storage.sql.exec(
            "INSERT OR REPLACE INTO documents VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
            job.id,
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
          this.ctx.storage.sql.exec(
            "DELETE FROM search WHERE version=? AND id=?",
            job.id,
            d.id,
          );
          this.ctx.storage.sql.exec(
            "INSERT INTO search VALUES (?,?,?,?)",
            job.id,
            d.id,
            d.title,
            d.text,
          );
        }
        for (const task of result.tasks) this.enqueue(job.id, task);
        this.ctx.storage.sql.exec(
          "UPDATE tasks SET done=1 WHERE id=?",
          next.id,
        );
      });
      await this.ctx.storage.put("job", {
        ...job,
        completed: job.completed + 1,
      });
      await this.ctx.storage.setAlarm(Date.now() + 1000);
    } catch (error) {
      const current = await this.ctx.storage.get<Job>("job");
      if (current?.id !== job.id || current.state !== "running") return;
      // A missing source (gone draft, unknown RFC) is skipped; anything else fails the job.
      if (next && /returned (404|410)\b/.test(String(error))) {
        this.ctx.storage.sql.exec(
          "UPDATE tasks SET done=1 WHERE id=?",
          next.id,
        );
        await this.ctx.storage.put("job", {
          ...job,
          completed: job.completed + 1,
          // Capped at 100 URLs to keep the job record small.
          skipped: [...(job.skipped ?? []), JSON.parse(next.task).url].slice(
            0,
            100,
          ),
        });
        await this.ctx.storage.setAlarm(Date.now() + 1000);
        return;
      }
      await this.ctx.storage.put("job", {
        ...job,
        state: "failed",
        error: `${next ? JSON.parse(next.task).url : "publication"}: ${String(error)}`,
        finished: new Date().toISOString(),
      });
    }
  }
  query(filters: Filters = {}) {
    this.ensurePublication();
    const version = this.active();
    if (!version)
      throw new Error("No published snapshot; inspect gather_status");
    const clause = where(filters);
    const limit = Math.max(1, Math.min(200, filters.limit ?? 50));
    const offset = Math.max(0, Math.min(100_000, filters.offset ?? 0));
    const rows = this.ctx.storage.sql
      .exec<Stored>(
        `SELECT * FROM documents WHERE version=?${clause.sql} ORDER BY date,id LIMIT ? OFFSET ?`,
        version,
        ...clause.bindings,
        limit + 1,
        offset,
      )
      .toArray();
    return {
      items: rows.slice(0, limit).map(unpack),
      nextOffset: rows.length > limit ? offset + limit : null,
      version,
    };
  }
  count(filters: Filters = {}) {
    this.ensurePublication();
    const version = this.active();
    if (!version) throw new Error("No published snapshot");
    const clause = where(filters);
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
    const row = this.ctx.storage.sql
      .exec<Stored>(
        `SELECT * FROM documents WHERE version=? AND ${byUrl ? "url" : "id"}=? LIMIT 1`,
        this.active() ?? "",
        id,
      )
      .toArray()[0];
    return row ? { ...unpack(row), version: row.version } : null;
  }
  search(query: string, filters: Filters = {}) {
    this.ensurePublication();
    const tokens = query.match(/[\p{L}\p{N}_-]+/gu)?.slice(0, 30) ?? [];
    if (!tokens.length) return { items: [], mode: "lexical" };
    const match = tokens.map((t) => `"${t}"`).join(" OR ");
    const clause = where(filters, "documents.");
    const rows = this.ctx.storage.sql
      .exec<Stored & { score: number }>(
        `SELECT documents.*, rank score FROM search JOIN documents USING(version,id)
      WHERE search MATCH ? AND documents.version=?${clause.sql} ORDER BY rank LIMIT ?`,
        match,
        this.active() ?? "",
        ...clause.bindings,
        Math.min(100, filters.limit ?? 20),
      )
      .toArray();
    return {
      items: rows.map((row) => ({
        ...unpack(row),
        text: row.text.slice(0, 1200),
        partial: row.text.length > 1200,
      })),
      mode: "lexical",
      exhaustive: false,
    };
  }
  overview() {
    this.ensurePublication();
    const version = this.active();
    return {
      version,
      coverage: this.ctx.storage.sql
        .exec(
          "SELECT kind,count(*) documents,min(date) earliest,max(date) latest FROM documents WHERE version=? GROUP BY kind",
          version ?? "",
        )
        .toArray(),
      warning:
        "Coverage is gathered material only; missing records are not evidence of no discussion.",
    };
  }
}
