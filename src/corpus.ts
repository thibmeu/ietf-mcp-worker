import { DurableObject } from "cloudflare:workers";
import {
  CorpusConfig,
  Gate,
  hash,
  type Document,
  type Filters,
  type Job,
  type Task,
} from "./domain";
import { corpusClient, type Env } from "./env";
import { publicUrl, sharedFetch, USER_AGENT } from "./fetch";
import {
  api,
  discoverMailRepos,
  githubRepoTask,
  ietfMailList,
  initialTasks,
  processTask,
  slug,
} from "./sources";
import { fetchMail } from "./mail";
import {
  SKIP_INDEX_KINDS,
  chunkDocument,
  embed,
  indexCorpusRouter,
  indexDocuments,
  vectorId,
  type IndexableDoc,
  type RouterEntry,
} from "./embeddings";
import { SEED, SEED_SCHEMA, seedDocuments, seedWanted, tarFiles } from "./seed";
import { consolidate, mailAddress, peopleDocuments, roleLabel } from "./people";
import { clusterCount, kmeans, topicDocuments, type Unit } from "./topics";
import {
  attachRoles,
  buildRoleIndex,
  findReplies,
  grepDocs,
  listLabels,
  listPeople,
  listThreads,
  queryDocs,
  resolveSearchChunks,
  scanDocs,
  searchDocs,
  unpack,
  where,
  whereWithRole,
  type ChunkHit,
  type RoleIndex,
  type Stored,
  type VectorIdHit,
} from "./corpus-read";

export { where, type ChunkHit, type VectorIdHit };

const MAX_SEED_BYTES = 256 * 1024 * 1024;
const SEED_CHUNK = 1_000_000;
const SKIP_KINDS_SQL = [...SKIP_INDEX_KINDS].map((k) => `'${k}'`).join(",");
const FULL_REBUILD_MS = 7 * 86400_000;
const PUBLIC_REFRESH_COOLDOWN_MS = 3600_000;
const FAILED_REFRESH_COOLDOWN_MS = 300_000;

export class Corpus extends DurableObject<Env> {
  private writer = new Gate(1);
  private writing = false;
  private cancelled = new Set<string>();
  private cachedIndexing?: {
    version: string;
    docs: number;
    vecs: number;
    indexed: number;
    eligible: number;
  };
  private cachedRoles?: RoleIndex;
  private lastAlarmError?: string;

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
      "CREATE VIRTUAL TABLE IF NOT EXISTS search_fts USING fts5(title,text,content='documents',content_rowid='rowid')",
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
      "CREATE TABLE IF NOT EXISTS publication (version TEXT PRIMARY KEY, published TEXT)",
    );
    ctx.storage.sql.exec(
      "CREATE TABLE IF NOT EXISTS seed_blob (job TEXT, part INTEGER, data BLOB, PRIMARY KEY(job,part))",
    );
    ctx.storage.sql.exec(
      "CREATE TABLE IF NOT EXISTS kv_stats (version TEXT PRIMARY KEY, docs INTEGER, vecs INTEGER, indexed INTEGER, eligible INTEGER)",
    );
    ctx.storage.sql.exec(
      "CREATE TABLE IF NOT EXISTS vector_chunks (vid TEXT PRIMARY KEY, id TEXT NOT NULL, hash TEXT NOT NULL, startLine INTEGER NOT NULL, endLine INTEGER NOT NULL)",
    );
    ctx.storage.sql.exec("CREATE INDEX IF NOT EXISTS vc_by_doc ON vector_chunks(id, hash)");
  }

  /** Atomic shared daily budget per kind (gather, summary). */
  reserveExecution(limit: number, kind = "gather") {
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
  private hasLegacyFts() {
    return (
      this.ctx.storage.sql
        .exec("SELECT 1 FROM sqlite_master WHERE type='table' AND name='search'")
        .toArray().length > 0
    );
  }
  private activePub() {
    return this.ctx.storage.sql
      .exec<{ version: string; published: string }>(
        "SELECT version, published FROM publication LIMIT 1",
      )
      .toArray()[0];
  }
  private active() {
    return this.activePub()?.version;
  }
  private freshness(published?: string): {
    published?: string;
    ageDays?: number;
    stale?: boolean;
  } {
    if (!published) return {};
    const ms = Date.parse(published);
    const ageDays = Number.isFinite(ms)
      ? Math.max(0, Math.floor((Date.now() - ms) / 86400_000))
      : 0;
    return { published, ageDays, ...(ageDays >= 7 ? { stale: true } : {}) };
  }
  private ensurePublication() {
    this.ctx.storage.sql.exec(
      "CREATE TABLE IF NOT EXISTS publication (version TEXT PRIMARY KEY, published TEXT)",
    );
  }
  private roleIndex(version: string) {
    if (this.cachedRoles?.version === version) return this.cachedRoles;
    this.cachedRoles = buildRoleIndex(this.ctx.storage.sql, version);
    return this.cachedRoles;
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
  /** Delete up to `limit` non-active document rows (and their FTS entries) in one short sync txn. */
  private purgeOldBatch(keep: string, nonFts: Set<string>, limit = 250): boolean {
    const rows = this.ctx.storage.sql
      .exec<{ rowid: number; version: string; title: string; text: string }>(
        "SELECT rowid, version, title, text FROM documents WHERE version != ? LIMIT ?",
        keep,
        limit,
      )
      .toArray();
    if (!rows.length) return false;
    this.ctx.storage.transactionSync(() => {
      for (const r of rows) {
        if (!nonFts.has(r.version)) {
          this.ctx.storage.sql.exec(
            "INSERT INTO search_fts(search_fts, rowid, title, text) VALUES('delete', ?, ?, ?)",
            r.rowid,
            r.title,
            r.text,
          );
        }
        this.ctx.storage.sql.exec("DELETE FROM documents WHERE rowid=?", r.rowid);
      }
    });
    return rows.length === limit;
  }
  private async purgeOldTick(): Promise<boolean> {
    this.ensurePublication();
    const keep = this.active() ?? "";
    const nonFts = new Set((await this.ctx.storage.get<string[]>("non_fts_versions")) ?? []);
    const startedAt = Date.now();
    for (let i = 0; i < 4; i++) {
      const more = this.purgeOldBatch(keep, nonFts, 250);
      if (!more) {
        if (nonFts.size) await this.ctx.storage.delete("non_fts_versions");
        return false;
      }
      if (Date.now() - startedAt > 1_500) break;
    }
    await this.ctx.storage.setAlarm(Date.now() + 50);
    return true;
  }
  private async cleanStaging(keep?: string): Promise<boolean> {
    const active = keep ?? this.active() ?? "";
    const nonFts = new Set((await this.ctx.storage.get<string[]>("non_fts_versions")) ?? []);
    this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec("DELETE FROM tasks");
      this.ctx.storage.sql.exec("DELETE FROM unit_vectors");
      this.ctx.storage.sql.exec("DELETE FROM identity_links WHERE version != '_cache'");
      this.ctx.storage.sql.exec("DELETE FROM seed_blob");
    });
    let more = false;
    for (let i = 0; i < 2; i++) {
      more = this.purgeOldBatch(active, nonFts, 250);
      if (!more) break;
    }
    if (!more && nonFts.size) await this.ctx.storage.delete("non_fts_versions");
    return more;
  }
  private async jobActive(jobId: string) {
    if (this.cancelled.has(jobId)) return false;
    const current = await this.ctx.storage.get<Job>("job");
    return !this.cancelled.has(jobId) && current?.id === jobId && current.state === "running";
  }
  async start(
    input: unknown,
    options?: { publicBudget?: number; delta?: boolean; full?: boolean },
  ) {
    return this.writer.run(() => this.startJob(input, options));
  }
  private deltaTasks(config: CorpusConfig, version: string, sinceIso: string): Task[] {
    const tasks: Task[] = [];
    const sinceDate = sinceIso.slice(0, 10);

    // 1. Mailing lists via IMAP UID cursor (group's primary list + explicit config.lists).
    const lists = new Set<string>(config.lists ?? []);
    if (config.group) {
      const grp = this.ctx.storage.sql
        .exec<{ metadata: string }>(
          "SELECT metadata FROM documents WHERE version=? AND kind='groups' LIMIT 1",
          version,
        )
        .toArray()[0];
      if (grp) {
        const list = ietfMailList((JSON.parse(grp.metadata) as { list_email?: string }).list_email);
        if (list) lists.add(list);
      }
      // Seeded corpora omit kind='groups'; recover IETF mailing list names from existing thread IDs.
      if (!lists.size && !grp) {
        for (const { list } of this.ctx.storage.sql
          .exec<{ list: string }>(
            "SELECT DISTINCT substr(id, 9, instr(substr(id, 9), '/') - 1) list FROM documents WHERE version=? AND kind='threads' AND id GLOB 'threads/*/*' AND id NOT GLOB 'threads/seed/*'",
            version,
          )
          .toArray()) {
          if (/^[a-z0-9][a-z0-9._-]+$/.test(list)) lists.add(list);
        }
      }
    }
    for (const list of lists) {
      const row = this.ctx.storage.sql
        .exec<{ maxUid: number | null; epoch: string | null; latestDate: string | null }>(
          `SELECT
             max(CAST(json_extract(metadata, '$.uid') AS INTEGER)) maxUid,
             max(CAST(json_extract(metadata, '$.uidValidity') AS TEXT)) epoch,
             max(date) latestDate
           FROM documents WHERE version=? AND kind='threads' AND id GLOB ?`,
          version,
          `threads/${list}/*`,
        )
        .one();
      const mailSince = row.latestDate
        ? new Date(Math.max(0, Date.parse(row.latestDate) - 86400_000)).toISOString().slice(0, 10)
        : sinceDate;
      tasks.push({
        type: "mail",
        url: list,
        data: {
          since: mailSince,
          ...(row.maxUid && row.maxUid > 0 ? { after: row.maxUid } : {}),
          ...(row.epoch ? { epoch: row.epoch } : {}),
          append: true,
        },
      });
    }

    // 2. GitHub repos updated since watermark (config.repos + repos already gathered in snapshot).
    const repos = new Set<string>(config.repos ?? []);
    for (const { id } of this.ctx.storage.sql
      .exec<{ id: string }>(
        "SELECT id FROM documents WHERE version=? AND kind IN ('issues','pulls') AND id NOT LIKE '%/comments/%' AND id NOT LIKE '%/details'",
        version,
      )
      .toArray()) {
      const parts = id.split("/");
      if (parts.length >= 4) repos.add(`${parts[1]}/${parts[2]}`);
    }
    for (const repo of repos) {
      tasks.push({
        type: "github",
        url: `https://api.github.com/repos/${repo}/issues?state=all&since=${encodeURIComponent(sinceIso)}&per_page=100&page=1`,
        data: { repo },
      });
    }

    // 3. Datatracker drafts (WG + individual) updated since watermark.
    if (config.group) {
      tasks.push(
        {
          type: "documents",
          url: api("doc/document", {
            group__acronym: config.group,
            type: "draft",
            time__gte: sinceIso,
          }),
        },
        {
          type: "documents",
          url: api("doc/document", {
            name__contains: `-${config.group}`,
            type: "draft",
            time__gte: sinceIso,
          }),
        },
      );
      for (const list of lists) {
        if (list !== config.group) {
          tasks.push({
            type: "documents",
            url: api("doc/document", {
              name__contains: `-${list}`,
              type: "draft",
              time__gte: sinceIso,
            }),
          });
        }
      }
    }

    // 4. Recent draft submissions.
    if (config.recentDays) {
      tasks.push({
        type: "submissions",
        url: api("submit/submission", {
          state: "posted",
          submission_date__gte: sinceDate,
          order_by: "-id",
          ...(config.newDraftsOnly ? { rev: "00" } : {}),
        }),
      });
    }

    // 5. Immutable RFCs: paginate deterministically and fetch only missing RFC numbers.
    if (config.name === "rfcs") {
      tasks.push({
        type: "rfc-list",
        url: api("doc/document", { type: "rfc", order_by: "id" }),
        data: { onlyMissing: true },
      });
    }

    return tasks;
  }
  private async startJob(
    input: unknown,
    options?: { publicBudget?: number; delta?: boolean; full?: boolean },
  ) {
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
    const activeVersion = this.active();
    if (options?.publicBudget !== undefined && activeVersion) {
      const finished = Date.parse(running?.finished ?? "");
      if (running?.state === "done" && Date.now() - finished < PUBLIC_REFRESH_COOLDOWN_MS)
        return { reused: true, ...(await this.status()) };
      if (running?.state === "failed" && Date.now() - finished < FAILED_REFRESH_COOLDOWN_MS)
        return { reused: true, ...(await this.status()) };
    }

    const lastFull = (await this.ctx.storage.get<number>("last_full_publish")) ?? 0;
    const sameConfig = running ? JSON.stringify(running.config) === JSON.stringify(config) : false;
    const canDelta =
      Boolean(activeVersion) &&
      !this.hasLegacyFts() &&
      !options?.full &&
      sameConfig &&
      config.name !== "groups" &&
      (options?.delta === true || (lastFull > 0 && Date.now() - lastFull < FULL_REBUILD_MS));

    if (canDelta && activeVersion) {
      const pubRow = this.ctx.storage.sql
        .exec<{ published: string }>("SELECT published FROM publication LIMIT 1")
        .toArray()[0];
      const watermarkMs = Math.max(
        0,
        (Date.parse(running?.finished ?? pubRow?.published ?? "") || Date.now() - 3600_000) -
          300_000,
      );
      const dTasks = this.deltaTasks(config, activeVersion, new Date(watermarkMs).toISOString());
      if (dTasks.length) {
        const job: Job = {
          id: crypto.randomUUID(),
          config,
          state: "running",
          started: new Date().toISOString(),
          completed: 0,
          delta: true,
        };
        this.cancelled.clear();
        this.ctx.storage.transactionSync(() => {
          this.ctx.storage.sql.exec("DELETE FROM tasks");
          for (const task of dTasks) this.enqueue(job.id, task);
        });
        await this.ctx.storage.put("job", job);
        await this.ctx.storage.setAlarm(Date.now() + 1);
        return job;
      }
    }

    // Full rebuilds (new corpora, legacy FTS migrations, >7d rebuilds) always consume DAILY_GATHERS.
    if (
      options?.publicBudget !== undefined &&
      (!Number.isSafeInteger(options.publicBudget) ||
        options.publicBudget < 1 ||
        !(await corpusClient(this.env, "_registry").reserveExecution(
          options.publicBudget,
          "gather",
        )))
    ) {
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
      !activeVersion && (bareGroup || bareList || config.name === "groups")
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
    await this.cleanStaging();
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
      const data = JSON.parse(res.body) as { objects?: { list_email?: string }[] };
      const list = ietfMailList(data.objects?.[0]?.list_email);
      if (!list) return;
      const latest = this.ctx.storage.sql
        .exec<{ d: string | null }>(
          "SELECT max(date) d FROM documents WHERE version=? AND kind='threads' AND date!=''",
          version,
        )
        .one().d;
      const since =
        latest?.slice(0, 10) ?? new Date(Date.now() - 30 * 86400_000).toISOString().slice(0, 10);
      return { type: "mail", url: list, data: { since, append: true } };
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
      if (job.delta) this.ctx.storage.sql.exec("DELETE FROM tasks");
      else await this.cleanStaging();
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
    const data = task.data as { sha256: string; done: number; verified?: boolean };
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
      const labelsJson = JSON.stringify(d.labels ?? []);
      const state = d.state ?? "";
      const prev = this.ctx.storage.sql
        .exec<{
          rowid: number;
          title: string;
          text: string;
          hash: string;
          state: string;
          labels: string;
        }>(
          "SELECT rowid, title, text, hash, state, labels FROM documents WHERE version=? AND id=?",
          version,
          d.id,
        )
        .toArray()[0];
      if (
        prev &&
        prev.hash === d.hash &&
        prev.title === d.title &&
        prev.state === state &&
        prev.labels === labelsJson
      )
        continue;
      if (prev) {
        this.ctx.storage.sql.exec(
          "INSERT INTO search_fts(search_fts, rowid, title, text) VALUES('delete', ?, ?, ?)",
          prev.rowid,
          prev.title,
          prev.text,
        );
      }
      const inserted = this.ctx.storage.sql
        .exec<{ rowid: number }>(
          "INSERT OR REPLACE INTO documents VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?) RETURNING rowid",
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
          state,
          labelsJson,
          JSON.stringify(d.metadata ?? {}),
          d.hash,
        )
        .one();
      this.ctx.storage.sql.exec(
        "INSERT INTO search_fts(rowid, title, text) VALUES (?,?,?)",
        inserted.rowid,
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
  private carryForwardBatch(fromVersion: string, toVersion: string, kind: string, limit = 150) {
    const rows = this.ctx.storage.sql
      .exec<Stored>(
        `SELECT version,id,kind,title,text,url,date,author,thread,replyTo,state,labels,metadata,hash
         FROM documents
         WHERE version=? AND kind=?
           AND NOT EXISTS (SELECT 1 FROM documents d2 WHERE d2.version=? AND d2.id=documents.id)
         LIMIT ?`,
        fromVersion,
        kind,
        toVersion,
        limit,
      )
      .toArray();
    if (!rows.length) return false;
    this.ctx.storage.transactionSync(() => {
      for (const r of rows) {
        const ins = this.ctx.storage.sql
          .exec<{ rowid: number }>(
            "INSERT OR IGNORE INTO documents VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?) RETURNING rowid",
            toVersion,
            r.id,
            r.kind,
            r.title,
            r.text,
            r.url,
            r.date,
            r.author,
            r.thread,
            r.replyTo,
            r.state,
            r.labels,
            r.metadata,
            r.hash,
          )
          .toArray()[0];
        if (ins) {
          this.ctx.storage.sql.exec(
            "INSERT INTO search_fts(rowid, title, text) VALUES (?,?,?)",
            ins.rowid,
            r.title,
            r.text,
          );
        }
      }
    });
    return rows.length === limit;
  }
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
    const prevActive = this.active();
    if ((!phase || phase === "carry") && prevActive && prevActive !== job.id) {
      const carryKind =
        job.config.name === "rfcs"
          ? "rfcs"
          : job.config.group &&
              (phase === "carry" ||
                this.ctx.storage.sql
                  .exec<{ n: number }>(
                    "SELECT count(*) n FROM documents WHERE version=? AND kind='threads'",
                    job.id,
                  )
                  .one().n === 0)
            ? "threads"
            : undefined;
      if (carryKind) {
        const startedAt = Date.now();
        let more = false;
        let copiedAny = false;
        for (let i = 0; i < 4; i++) {
          more = this.carryForwardBatch(prevActive, job.id, carryKind, 150);
          if (more) copiedAny = true;
          if (!more || Date.now() - startedAt > 1_500) break;
        }
        if (copiedAny || phase === "carry") {
          const note = `carried-${carryKind}:${prevActive}`;
          const skipped = job.skipped?.includes(note)
            ? job.skipped
            : [...(job.skipped ?? []), note].slice(0, 100);
          if (more) {
            await this.ctx.storage.put("job", {
              ...job,
              phase: "carry",
              skipped,
              updated: new Date().toISOString(),
            });
            await this.ctx.storage.setAlarm(Date.now() + 50);
            return true;
          }
          job = { ...job, skipped };
        }
      }
      phase = undefined;
    }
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
    // Reuse persisted alias -> personId links so repeat full rebuilds only look up new authors.
    const tasks: Task[] = this.ctx.storage.sql
      .exec<{ author: string }>(
        `SELECT DISTINCT author FROM documents d
         WHERE d.version=? AND d.kind='threads' AND d.author!=''
           AND NOT EXISTS (SELECT 1 FROM identity_links l WHERE l.version='_cache' AND l.alias=d.author)
         LIMIT 3000`,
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
        "SELECT alias, personId FROM identity_links WHERE version IN (?, '_cache')",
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
    const alarmError =
      this.lastAlarmError ?? (await this.ctx.storage.get<string>("last_alarm_error"));
    return {
      job,
      ...(alarmError ? { alarmError } : {}),
      publication: this.ctx.storage.sql.exec("SELECT * FROM publication").toArray(),
      pending: this.ctx.storage.sql
        .exec<{ n: number }>("SELECT count(*) n FROM tasks WHERE done=0")
        .one().n,
    };
  }
  async stop() {
    const job = await this.ctx.storage.get<Job>("job");
    let moreToPurge = false;
    if (job?.state === "running") {
      this.cancelled.add(job.id);
      await this.ctx.storage.put("job", {
        ...job,
        state: "cancelled",
        finished: new Date().toISOString(),
      });
      if (!this.writing) {
        this.ensurePublication();
        if (job.delta) this.ctx.storage.sql.exec("DELETE FROM tasks");
        else moreToPurge = await this.cleanStaging();
      }
    }
    if (moreToPurge) await this.ctx.storage.setAlarm(Date.now() + 50);
    else await this.ctx.storage.deleteAlarm();
    return this.status();
  }
  private async finishDelta(job: Job) {
    if (!(await this.jobActive(job.id))) return;
    this.cachedIndexing = undefined;
    this.cachedRoles = undefined;
    const now = new Date().toISOString();
    this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec("UPDATE publication SET published=?", now);
      this.ctx.storage.sql.exec("DELETE FROM tasks");
    });
    await this.ctx.storage.delete("index_cursor");
    await this.ctx.storage.put("job", { ...job, state: "done", finished: now });
    if (this.env.VECTORS) await this.ctx.storage.setAlarm(Date.now() + 250);
  }
  private async publishJob(job: Job) {
    if (!(await this.jobActive(job.id))) return;
    this.ensurePublication();
    const prevActive = this.active();
    const staged = this.ctx.storage.sql
      .exec<{ n: number }>("SELECT count(*) n FROM documents WHERE version=?", job.id)
      .one().n;
    if (!staged)
      throw new Error(
        prevActive
          ? "Refresh produced no documents; kept the old snapshot"
          : "Gather produced no documents",
      );
    const version = job.id;
    const wasLegacy = this.hasLegacyFts();
    this.cachedIndexing = undefined;
    this.cachedRoles = undefined;
    const now = new Date().toISOString();
    this.ctx.storage.transactionSync(() => {
      this.ensurePublication();
      this.ctx.storage.sql.exec("DELETE FROM publication");
      this.ctx.storage.sql.exec("INSERT INTO publication VALUES (?,?)", version, now);
      if (wasLegacy) this.ctx.storage.sql.exec("DROP TABLE IF EXISTS search");
      this.ctx.storage.sql.exec("DELETE FROM tasks");
      this.ctx.storage.sql.exec("DELETE FROM seed_blob");
    });
    if (wasLegacy && prevActive && prevActive !== version) {
      const existing = (await this.ctx.storage.get<string[]>("non_fts_versions")) ?? [];
      if (!existing.includes(prevActive))
        await this.ctx.storage.put("non_fts_versions", [...existing, prevActive]);
    }
    await this.ctx.storage.put("last_full_publish", Date.now());
    await this.ctx.storage.put("job", {
      ...job,
      state: "done",
      finished: now,
    });
    const hasOld =
      this.ctx.storage.sql
        .exec("SELECT 1 FROM documents WHERE version != ? LIMIT 1", version)
        .toArray().length > 0;
    if (hasOld || this.env.VECTORS) await this.ctx.storage.setAlarm(Date.now() + 50);
  }
  async alarm() {
    return this.writer.run(async () => {
      this.writing = true;
      try {
        await this.tick();
        this.lastAlarmError = undefined;
        await this.ctx.storage.delete("last_alarm_error");
      } catch (err) {
        const message = String(err);
        this.lastAlarmError = message;
        await this.ctx.storage.put("last_alarm_error", message);
        await this.ctx.storage.sync();
        console.error(JSON.stringify({ event: "corpus_alarm_failed", error: message }));
        throw err;
      } finally {
        this.writing = false;
        const job = await this.ctx.storage.get<Job>("job");
        if (job?.state === "cancelled" || (job && this.cancelled.has(job.id))) {
          this.ensurePublication();
          if (job.delta) this.ctx.storage.sql.exec("DELETE FROM tasks");
          else if (await this.cleanStaging()) await this.ctx.storage.setAlarm(Date.now() + 50);
        }
      }
    });
  }
  private async indexTick(initial: Job | undefined) {
    if (!this.env.VECTORS) return;
    this.ensurePublication();
    const version = this.active();
    const startedAt = Date.now();
    const BUDGET_MS = 10_000;

    const sup = version ? this.roleIndex(version).supersededDrafts : new Set<string>();
    const supJson = sup.size ? JSON.stringify([...sup]) : "";
    while (Date.now() - startedAt < BUDGET_MS) {
      if ((await this.ctx.storage.get<Job>("job"))?.state === "running") return;
      let stale = this.ctx.storage.sql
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
      if (!stale.length && supJson) {
        stale = this.ctx.storage.sql
          .exec<{ id: string; hash: string; chunks: number; corpus: string }>(
            "SELECT id, hash, chunks, corpus FROM vectors WHERE id IN (SELECT value FROM json_each(?)) LIMIT 10",
            supJson,
          )
          .toArray();
      }
      if (!stale.length) break;
      for (const row of stale) {
        const ids = await Promise.all(
          Array.from({ length: row.chunks }, (_, i) => vectorId(row.corpus, row.id, row.hash, i)),
        );
        for (let start = 0; start < ids.length; start += 100)
          await this.env.VECTORS.deleteByIds(ids.slice(start, start + 100));
        this.ctx.storage.sql.exec("DELETE FROM vectors WHERE id=? AND hash=?", row.id, row.hash);
        this.ctx.storage.sql.exec(
          "DELETE FROM vector_chunks WHERE id=? AND hash=?",
          row.id,
          row.hash,
        );
        this.cachedIndexing = undefined;
        if (Date.now() - startedAt >= BUDGET_MS) {
          await this.ctx.storage.setAlarm(Date.now() + 50);
          return;
        }
      }
    }

    const corpusName = initial?.config?.name;
    if (version && corpusName && this.env.EMBEDDINGS === "on" && this.env.AI) {
      const saved = await this.ctx.storage.get<{ version: string; date: string; id: string }>(
        "index_cursor",
      );
      let cursor = saved?.version === version ? { date: saved.date, id: saved.id } : undefined;

      while (Date.now() - startedAt < BUDGET_MS) {
        if (
          (await this.ctx.storage.get<Job>("job"))?.state === "running" ||
          this.active() !== version
        )
          return;
        const rawPending = this.ctx.storage.sql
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
        if (!rawPending.length) {
          if (saved || cursor) await this.ctx.storage.delete("index_cursor");
          if (cursor) {
            const hasRetryable =
              this.ctx.storage.sql
                .exec(
                  `SELECT 1 FROM documents d
                   WHERE d.version = ? AND d.kind NOT IN (${SKIP_KINDS_SQL})
                     AND EXISTS (SELECT 1 FROM vectors v WHERE v.id = d.id AND v.hash = d.hash AND v.complete < 0 AND v.complete > -3)
                   LIMIT 1`,
                  version,
                )
                .toArray().length > 0;
            if (hasRetryable) {
              await this.ctx.storage.setAlarm(Date.now() + 30_000);
              return;
            }
          }
          const routerVersion = await this.ctx.storage.get<string>("router_version");
          if (routerVersion !== version) {
            const entries = this.routerEntries(corpusName, version);
            const prevSlots = (await this.ctx.storage.get<number>("router_slots")) ?? 0;
            const slots = await indexCorpusRouter(this.env, corpusName, entries, prevSlots);
            await this.ctx.storage.put("router_version", version);
            await this.ctx.storage.put("router_slots", slots);
          }
          break;
        }
        const pending = sup.size ? rawPending.filter((d) => !sup.has(d.id)) : rawPending;
        if (!pending.length) {
          const last = rawPending.at(-1)!;
          cursor = { date: last.date, id: last.id };
          continue;
        }
        const groups: (IndexableDoc & { date: string })[][] = [];
        let current: (IndexableDoc & { date: string })[] = [];
        let chars = 0;
        for (const doc of pending) {
          if (current.length && chars + doc.text.length > 64_000) {
            groups.push(current);
            current = [];
            chars = 0;
          }
          current.push(doc);
          chars += doc.text.length;
        }
        if (current.length) groups.push(current);

        const indexBatch = async (docs: (IndexableDoc & { date: string })[]) => {
          const counts = await indexDocuments(this.env, corpusName, docs, (prepared, chunkRows) => {
            this.ctx.storage.transactionSync(() => {
              for (const doc of docs) {
                this.ctx.storage.sql.exec(
                  "INSERT OR REPLACE INTO vectors (id, hash, chunks, corpus, complete) VALUES (?,?,?,?,0)",
                  doc.id,
                  doc.hash,
                  prepared.get(doc.id) ?? 0,
                  corpusName,
                );
              }
              for (const c of chunkRows) {
                this.ctx.storage.sql.exec(
                  "INSERT OR REPLACE INTO vector_chunks (vid, id, hash, startLine, endLine) VALUES (?,?,?,?,?)",
                  c.vid,
                  c.id,
                  c.hash,
                  c.startLine,
                  c.endLine,
                );
              }
            });
            this.cachedIndexing = undefined;
          });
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
            await this.ctx.storage.setAlarm(Date.now() + 50);
            return;
          }
        }
      }
      if (Date.now() - startedAt >= BUDGET_MS) {
        if (cursor) await this.ctx.storage.put("index_cursor", { version, ...cursor });
        await this.ctx.storage.setAlarm(Date.now() + 50);
        return;
      }
    }

    // Locally backfill vector_chunks for previously indexed docs (zero AI / Vectorize calls).
    if (version) {
      while (Date.now() - startedAt < BUDGET_MS) {
        if (
          (await this.ctx.storage.get<Job>("job"))?.state === "running" ||
          this.active() !== version
        )
          return;
        const missing = this.ctx.storage.sql
          .exec<{ id: string; kind: string; text: string; hash: string; corpus: string }>(
            `SELECT d.id, d.kind, d.text, d.hash, v.corpus
             FROM vectors v
             JOIN documents d ON d.version=? AND d.id=v.id AND d.hash=v.hash
             WHERE v.complete=1 AND v.chunks>0
               AND NOT EXISTS (SELECT 1 FROM vector_chunks vc WHERE vc.id=v.id AND vc.hash=v.hash)
             LIMIT 16`,
            version,
          )
          .toArray();
        if (!missing.length) break;
        const built = await Promise.all(
          missing.map(async (doc) => {
            const chunks = chunkDocument(doc.kind, doc.text);
            const vids = await Promise.all(
              chunks.map((_, i) => vectorId(doc.corpus, doc.id, doc.hash, i)),
            );
            return { doc, chunks, vids };
          }),
        );
        this.ctx.storage.transactionSync(() => {
          for (const { doc, chunks, vids } of built) {
            if (!chunks.length) {
              this.ctx.storage.sql.exec(
                "UPDATE vectors SET chunks=0 WHERE id=? AND hash=?",
                doc.id,
                doc.hash,
              );
              continue;
            }
            for (let i = 0; i < chunks.length; i++) {
              this.ctx.storage.sql.exec(
                "INSERT OR REPLACE INTO vector_chunks (vid, id, hash, startLine, endLine) VALUES (?,?,?,?,?)",
                vids[i],
                doc.id,
                doc.hash,
                chunks[i].startLine,
                chunks[i].endLine,
              );
            }
          }
        });
        if (Date.now() - startedAt >= BUDGET_MS) {
          await this.ctx.storage.setAlarm(Date.now() + 50);
          return;
        }
      }
    }
  }
  private async tick() {
    const initial = await this.ctx.storage.get<Job>("job");
    if (!initial || initial.state !== "running") {
      if (await this.purgeOldTick()) return;
      await this.indexTick(initial);
      return;
    }
    let job: Job = initial;
    const targetVersion = job.delta ? this.active() : job.id;
    if (!targetVersion) {
      await this.ctx.storage.put("job", {
        ...job,
        state: "failed",
        error: "Delta refresh requires a published snapshot",
        finished: new Date().toISOString(),
      });
      return;
    }
    const startedAt = Date.now();
    for (let processed = 0; processed < 12; processed++) {
      if (processed > 0 && Date.now() - startedAt > 3500) {
        await this.ctx.storage.setAlarm(Date.now() + 50);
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
          if (job.delta) {
            await this.finishDelta(job);
            return;
          }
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
              : await processTask(task, (url, accept, ttl) =>
                  sharedFetch(this.env, url, accept, ttl),
                );
        const identityLinks: { alias: string; personId: string }[] = [];
        const regularDocs: Document[] = [];
        for (const d of result.docs) {
          if (d.kind === "identity-links") {
            const meta = d.metadata as { alias?: string; personId?: string };
            if (meta?.alias && meta?.personId)
              identityLinks.push({ alias: meta.alias, personId: meta.personId });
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
        const existingActive = task.type === "rfc-list" ? this.active() : undefined;
        let tasksToEnqueue = result.tasks;
        if (task.type === "rfc-list" && existingActive) {
          const rfcIds = result.tasks
            .filter((t) => t.type === "rfc" && t.data?.rfc)
            .map((t) => `rfcs/rfc${t.data!.rfc}`);
          if (rfcIds.length) {
            const have = new Set(
              this.ctx.storage.sql
                .exec<{ id: string }>(
                  "SELECT id FROM documents WHERE version=? AND id IN (SELECT value FROM json_each(?))",
                  existingActive,
                  JSON.stringify(rfcIds),
                )
                .toArray()
                .map((r) => r.id),
            );
            tasksToEnqueue = result.tasks.filter(
              (t) => !(t.type === "rfc" && t.data?.rfc && have.has(`rfcs/rfc${t.data.rfc}`)),
            );
          }
        }
        this.ctx.storage.transactionSync(() => {
          this.insert(targetVersion, docs);
          for (const link of identityLinks)
            this.ctx.storage.sql.exec(
              "INSERT OR REPLACE INTO identity_links VALUES ('_cache',?,?)",
              link.alias,
              link.personId,
            );
          for (const t of tasksToEnqueue) this.enqueue(job!.id, t);
          this.ctx.storage.sql.exec("UPDATE tasks SET done=1 WHERE id=?", next.id);
        });
        job = {
          ...job,
          completed: job.completed + 1,
          ...(job.phase === "rate-limited" ? { phase: undefined } : {}),
          updated: new Date().toISOString(),
        };
        await this.ctx.storage.delete("task_retry");
        await this.ctx.storage.put("job", job);
      } catch (error) {
        const current = await this.ctx.storage.get<Job>("job");
        if (current?.id !== job.id || current.state !== "running") return;
        const message = String(error);
        const parsedTask = next ? (JSON.parse(next.task) as Task) : undefined;
        const taskUrl = parsedTask?.url ?? "";
        const optional = Boolean(parsedTask?.data?.optional);
        const isMaterial = /\/meeting\/[^/]+\/materials\//.test(taskUrl);
        const skippable =
          next &&
          (/returned (404|410)\b/.test(message) ||
            (isMaterial &&
              (/returned 403\b/.test(message) ||
                /exceeds (8 MiB|300 pages|SQLite row limit)|Invalid PDF|PasswordException|FormatError/i.test(
                  message,
                ))) ||
            (parsedTask?.type === "mail" && /Invalid mailbox name/i.test(message)));
        if (skippable) {
          this.ctx.storage.sql.exec("UPDATE tasks SET done=1 WHERE id=?", next.id);
          await this.ctx.storage.delete("task_retry");
          job = {
            ...job,
            completed: job.completed + 1,
            ...(optional ? {} : { skipped: [...(job.skipped ?? []), taskUrl].slice(0, 100) }),
          };
          await this.ctx.storage.put("job", job);
          continue;
        }
        // Pause & resume on upstream rate-limit cooldowns instead of discarding staged work.
        const cooldownMatch = /Upstream cooling down until (\S+)/.exec(message);
        if (next && (cooldownMatch || /ratelimit-remaining=0/i.test(message))) {
          const parsedUntil = cooldownMatch ? Date.parse(cooldownMatch[1]) : NaN;
          const base = Number.isFinite(parsedUntil) ? parsedUntil : Date.now() + 900_000;
          const jitterMs = 5_000 + ((job.id.charCodeAt(0) * 997) % 55_000);
          const resumeAt = Math.min(
            Date.now() + 3_700_000,
            Math.max(Date.now() + 60_000, base + jitterMs),
          );
          await this.ctx.storage.put("job", {
            ...job,
            phase: "rate-limited",
            updated: new Date().toISOString(),
          });
          await this.ctx.storage.setAlarm(resumeAt);
          return;
        }
        // Retry transient single-task failures (timeouts, DO code-update resets, 5xx) before failing.
        if (
          next &&
          /TimeoutError|aborted due to timeout|Durable Object reset|returned 5\d\d\b|network connection lost|ECONNRESET/i.test(
            message,
          )
        ) {
          const prevRetry = await this.ctx.storage.get<{ id: number; count: number }>("task_retry");
          const count = prevRetry?.id === next.id ? prevRetry.count + 1 : 1;
          if (count <= 3) {
            await this.ctx.storage.put("task_retry", { id: next.id, count });
            await this.ctx.storage.setAlarm(Date.now() + 5_000 * 2 ** (count - 1));
            return;
          }
        }
        await this.ctx.storage.delete("task_retry");
        if (job.phase === "delta") {
          if (next) this.ctx.storage.sql.exec("UPDATE tasks SET done=1 WHERE id=?", next.id);
          await this.publishJob({
            ...job,
            skipped: [...(job.skipped ?? []), `mail-delta(${taskUrl}): ${message}`].slice(0, 100),
          });
          return;
        }
        this.ensurePublication();
        if (job.delta) {
          this.ctx.storage.sql.exec("DELETE FROM tasks");
          if (/Mailbox epoch changed/.test(message))
            await this.ctx.storage.delete("last_full_publish");
        } else if (await this.cleanStaging()) {
          await this.ctx.storage.setAlarm(Date.now() + 50);
        }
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

  private requireActivePub() {
    this.ensurePublication();
    const pub = this.activePub();
    if (!pub) throw new Error("No published snapshot; inspect gather_status");
    return pub;
  }
  private requireActive() {
    return this.requireActivePub().version;
  }
  query(filters: Filters = {}, chars?: number) {
    const pub = this.requireActivePub();
    return {
      ...queryDocs(this.ctx.storage.sql, pub.version, this.roleIndex(pub.version), filters, chars),
      ...this.freshness(pub.published),
    };
  }
  grep(pattern: string, filters: Filters = {}) {
    const pub = this.requireActivePub();
    return {
      ...grepDocs(this.ctx.storage.sql, pub.version, this.roleIndex(pub.version), pattern, filters),
      ...this.freshness(pub.published),
    };
  }
  scan(pattern: string, ignoreCase: boolean, filters: Filters = {}) {
    const pub = this.requireActivePub();
    return {
      ...scanDocs(
        this.ctx.storage.sql,
        pub.version,
        this.roleIndex(pub.version),
        pattern,
        ignoreCase,
        filters,
      ),
      ...this.freshness(pub.published),
    };
  }
  count(filters: Filters = {}) {
    const pub = this.requireActivePub();
    const clause = whereWithRole(this.roleIndex(pub.version), filters);
    return {
      count: this.ctx.storage.sql
        .exec<{ n: number }>(
          `SELECT count(*) n FROM documents WHERE version=?${clause.sql}`,
          pub.version,
          ...clause.bindings,
        )
        .one().n,
      version: pub.version,
      ...this.freshness(pub.published),
    };
  }
  get(id: string, byUrl = false) {
    this.ensurePublication();
    const pub = this.activePub();
    const version = pub?.version ?? "";
    const row = this.ctx.storage.sql
      .exec<Stored>(
        `SELECT * FROM documents WHERE version=? AND ${byUrl ? "url" : "id"}=? LIMIT 1`,
        version,
        id,
      )
      .toArray()[0];
    return row
      ? attachRoles(this.roleIndex(version), {
          ...unpack(row),
          version: row.version,
          ...this.freshness(pub?.published),
        })
      : null;
  }
  labels(filters: Filters = {}) {
    return listLabels(this.ctx.storage.sql, this.requireActive(), filters);
  }
  threads(filters: Filters = {}) {
    const pub = this.requireActivePub();
    return {
      ...listThreads(this.ctx.storage.sql, pub.version, this.roleIndex(pub.version), filters),
      ...this.freshness(pub.published),
    };
  }
  replies(messageId: string, filters: Filters = {}) {
    const pub = this.requireActivePub();
    return {
      ...findReplies(
        this.ctx.storage.sql,
        pub.version,
        this.roleIndex(pub.version),
        messageId,
        filters,
      ),
      ...this.freshness(pub.published),
    };
  }
  people(filters: Filters = {}) {
    const pub = this.requireActivePub();
    return {
      ...listPeople(this.ctx.storage.sql, pub.version, this.roleIndex(pub.version), filters),
      ...this.freshness(pub.published),
    };
  }
  search(query: string, filters: Filters = {}, chars = 1200) {
    const pub = this.requireActivePub();
    return {
      ...searchDocs(
        this.ctx.storage.sql,
        pub.version,
        this.roleIndex(pub.version),
        this.hasLegacyFts(),
        query,
        filters,
        chars,
      ),
      ...this.freshness(pub.published),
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
      return { indexed: this.cachedIndexing.indexed, eligible: this.cachedIndexing.eligible };
    const persisted = this.ctx.storage.sql
      .exec<{ docs: number; vecs: number; indexed: number; eligible: number }>(
        "SELECT docs, vecs, indexed, eligible FROM kv_stats WHERE version=? LIMIT 1",
        version,
      )
      .toArray()[0];
    if (persisted && persisted.docs === docs && persisted.vecs === vecs) {
      this.cachedIndexing = { version, ...persisted };
      return { indexed: persisted.indexed, eligible: persisted.eligible };
    }
    const sup = this.roleIndex(version).supersededDrafts;
    const supJson = sup.size ? JSON.stringify([...sup]) : "";
    const row = this.ctx.storage.sql
      .exec<{ eligible: number; done: number }>(
        `SELECT count(*) eligible,
                coalesce(sum(EXISTS (SELECT 1 FROM vectors v WHERE v.id=d.id AND v.hash=d.hash AND v.complete=1)), 0) done
         FROM documents d
         WHERE d.version=? AND d.kind NOT IN (${SKIP_KINDS_SQL})`,
        version,
      )
      .one();
    const supIndexed = supJson
      ? this.ctx.storage.sql
          .exec<{ n: number }>(
            `SELECT count(*) n FROM vectors v
             JOIN documents d ON d.version=? AND d.id=v.id AND d.hash=v.hash
             WHERE v.complete=1 AND v.id IN (SELECT value FROM json_each(?))`,
            version,
            supJson,
          )
          .one().n
      : 0;
    const eligible = Math.max(0, row.eligible - sup.size);
    const indexed = Math.min(eligible, Math.max(0, row.done - supIndexed));
    this.cachedIndexing = {
      version,
      docs,
      vecs,
      indexed,
      eligible,
    };
    this.ctx.storage.sql.exec("DELETE FROM kv_stats WHERE version != ?", version);
    this.ctx.storage.sql.exec(
      "INSERT OR REPLACE INTO kv_stats VALUES (?,?,?,?,?)",
      version,
      docs,
      vecs,
      indexed,
      eligible,
    );
    return { indexed, eligible };
  }
  resolveChunks(
    hits: (ChunkHit | VectorIdHit)[],
    filters: Filters = {},
    lexicalQuery?: string,
    excludeId?: string,
  ) {
    const pub = this.requireActivePub();
    let resolvedHits: ChunkHit[];
    let needsMetadataFallback = false;
    if (hits.length && "vid" in hits[0]) {
      const vidHits = (hits as VectorIdHit[]).slice(0, 100);
      const rows = this.ctx.storage.sql
        .exec<{ vid: string; id: string; hash: string; startLine: number; endLine: number }>(
          "SELECT vid, id, hash, startLine, endLine FROM vector_chunks WHERE vid IN (SELECT value FROM json_each(?))",
          JSON.stringify(vidHits.map((h) => h.vid)),
        )
        .toArray();
      const byVid = new Map(rows.map((r) => [r.vid, r]));
      resolvedHits = [];
      for (const h of vidHits) {
        const r = byVid.get(h.vid);
        if (r && (!excludeId || r.id !== excludeId))
          resolvedHits.push({
            id: r.id,
            hash: r.hash,
            score: h.score,
            startLine: r.startLine,
            endLine: r.endLine,
          });
      }
      if (!resolvedHits.length) {
        const hasPendingChunks =
          this.ctx.storage.sql
            .exec(
              `SELECT 1 FROM vectors v
               JOIN documents d ON d.version=? AND d.id=v.id AND d.hash=v.hash
               WHERE v.complete=1 AND v.chunks>0
                 AND NOT EXISTS (SELECT 1 FROM vector_chunks vc WHERE vc.id=v.id AND vc.hash=v.hash)
               LIMIT 1`,
              pub.version,
            )
            .toArray().length > 0;
        if (hasPendingChunks) needsMetadataFallback = true;
      }
    } else {
      resolvedHits = excludeId
        ? (hits as ChunkHit[]).filter((h) => h.id !== excludeId)
        : (hits as ChunkHit[]);
    }
    const res = resolveSearchChunks(
      this.ctx.storage.sql,
      pub.version,
      this.roleIndex(pub.version),
      this.hasLegacyFts(),
      this.indexingStats(pub.version),
      resolvedHits,
      filters,
      lexicalQuery,
    );
    return {
      ...res,
      ...this.freshness(pub.published),
      ...(needsMetadataFallback ? { needsMetadataFallback: true } : {}),
    };
  }
  private routerEntries(corpusName: string, version: string): RouterEntry[] {
    const entries: RouterEntry[] = [];
    const seen = new Set<string>();
    const push = (kind: string, label: string, text: string) => {
      const clean = text.trim();
      if (!clean || entries.length >= 12) return;
      const key = `${kind}:${label}`;
      if (seen.has(key)) return;
      seen.add(key);
      entries.push({ kind, label: label || corpusName, text: `${corpusName}: ${clean}` });
    };
    for (const row of this.ctx.storage.sql
      .exec<{ kind: string; title: string; text: string }>(
        "SELECT kind, title, substr(text,1,1000) text FROM documents WHERE version=? AND kind IN ('charters','groups') LIMIT 2",
        version,
      )
      .toArray()) {
      push(row.kind, row.title, `${row.title}\n${row.text}`);
    }
    for (const row of this.ctx.storage.sql
      .exec<{ title: string; text: string }>(
        "SELECT title, substr(text,1,600) text FROM documents WHERE version=? AND kind='topics' ORDER BY date DESC, id ASC LIMIT 6",
        version,
      )
      .toArray()) {
      push("topics", row.title, `${row.title}\n${row.text}`);
    }
    const draftTitles = this.ctx.storage.sql
      .exec<{ title: string }>(
        "SELECT DISTINCT title FROM documents WHERE version=? AND kind='drafts' AND title!='' ORDER BY date DESC LIMIT 12",
        version,
      )
      .toArray()
      .map((r) => r.title);
    if (draftTitles.length) push("drafts", `${corpusName} drafts`, draftTitles.join("; "));
    if (entries.length < 4) {
      const recent = this.ctx.storage.sql
        .exec<{ kind: string; title: string; text: string }>(
          "SELECT kind, title, substr(text,1,400) text FROM documents WHERE version=? AND kind IN ('threads','issues','rfcs') AND title!='' ORDER BY date DESC LIMIT ?",
          version,
          4 - entries.length,
        )
        .toArray();
      for (const r of recent) push(r.kind, r.title, `${r.title}\n${r.text}`);
    }
    return entries;
  }
  async kickIndex() {
    if (!this.env.VECTORS) return false;
    const job = await this.ctx.storage.get<Job>("job");
    if (job?.state === "running") return false;
    this.ensurePublication();
    const version = this.active();
    if (!version) return false;
    const routerVersion = await this.ctx.storage.get<string>("router_version");
    const sup = this.roleIndex(version).supersededDrafts;
    const supJson = sup.size ? JSON.stringify([...sup]) : "";
    const remaining = this.ctx.storage.sql
      .exec<{ n: number }>(
        `SELECT count(*) n FROM documents d
         WHERE d.version=? AND d.kind NOT IN (${SKIP_KINDS_SQL})
           ${supJson ? "AND d.id NOT IN (SELECT value FROM json_each(?))" : ""}
           AND NOT EXISTS (
             SELECT 1 FROM vectors v WHERE v.id=d.id AND v.hash=d.hash AND (v.complete=1 OR v.complete<=-3)
           )`,
        version,
        ...(supJson ? [supJson] : []),
      )
      .one().n;
    const hasSupersededVecs = supJson
      ? this.ctx.storage.sql
          .exec(
            "SELECT 1 FROM vectors WHERE id IN (SELECT value FROM json_each(?)) LIMIT 1",
            supJson,
          )
          .toArray().length > 0
      : false;
    const hasPendingChunks =
      this.ctx.storage.sql
        .exec(
          `SELECT 1 FROM vectors v
           JOIN documents d ON d.version=? AND d.id=v.id AND d.hash=v.hash
           WHERE v.complete=1 AND v.chunks>0
             AND NOT EXISTS (SELECT 1 FROM vector_chunks vc WHERE vc.id=v.id AND vc.hash=v.hash)
           LIMIT 1`,
          version,
        )
        .toArray().length > 0;
    if (!remaining && !hasSupersededVecs && !hasPendingChunks && routerVersion === version)
      return false;
    await this.ctx.storage.setAlarm(Date.now() + 250);
    return true;
  }
  overview() {
    this.ensurePublication();
    const pub = this.activePub();
    const version = pub?.version;
    const leadership = version ? this.roleIndex(version).leadership : [];
    return {
      version,
      ...this.freshness(pub?.published),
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
    const jobPending =
      job?.state === "running"
        ? this.ctx.storage.sql
            .exec<{ n: number }>("SELECT count(*) n FROM tasks WHERE job=? AND done=0", job.id)
            .one().n
        : 0;
    const routerSynced =
      Boolean(version) && (await this.ctx.storage.get<string>("router_version")) === version;
    const alarmError =
      this.lastAlarmError ?? (await this.ctx.storage.get<string>("last_alarm_error")) ?? null;
    return {
      version: version ?? null,
      published: pub?.published ?? null,
      dbBytes: this.ctx.storage.sql.databaseSize,
      documents,
      indexing,
      routerSynced,
      jobState: job?.state ?? null,
      jobPhase: job?.phase ?? null,
      jobCompleted: job?.completed ?? 0,
      jobPending,
      jobDelta: Boolean(job?.delta),
      jobError: job?.error ?? alarmError,
      jobFinished: job?.finished ?? null,
    };
  }
}
