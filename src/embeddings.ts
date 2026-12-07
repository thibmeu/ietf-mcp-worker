import { hash, sections, type Filters } from "./domain";
import { fetchClient, type Env } from "./env";

export const model = "@cf/baai/bge-small-en-v1.5" as const;
export const POOLING = "cls" as const;
export const QUERY_PREFIX = "Represent this sentence for searching relevant passages: ";
export const MAX_CHUNK_CHARS = 1200;
export const MAX_TOPK = 50;
export const MAX_TOPK_FAST = 100;
export const EMBED_TIMEOUT_MS = 2500;
export const SKIP_INDEX_KINDS = new Set([
  "people",
  "topics",
  "pulls",
  "digests",
  "roles",
  "draft-authors",
  "attendance",
  "resources",
]);

export class EmbedTimeoutError extends Error {
  constructor(ms: number) {
    super(`Query embedding timed out after ${ms}ms`);
    this.name = "EmbedTimeoutError";
  }
}

export function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return new Promise<T>((resolve, reject) => {
    timer = setTimeout(() => reject(new EmbedTimeoutError(ms)), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

export type Chunk = { text: string; startLine: number; endLine: number };

/** Convert leading YYYY-MM-DD of an ISO date string to numeric YYYYMMDD for Vectorize range filters. */
export function dateToNumber(date?: string): number | undefined {
  const m = date ? /^(\d{4})-(\d{2})-(\d{2})/.exec(date) : null;
  return m ? Number(m[1] + m[2] + m[3]) : undefined;
}

/** Raw 64-byte SHA-256 hex vector ID (Vectorize's exact ID limit; never add a prefix). */
export function vectorId(corpus: string, id: string, contentHash: string, chunkIndex: number) {
  return hash(`${corpus}:${id}:${contentHash}:${chunkIndex}`);
}

function chunkRange(lines: string[], fromLine: number, toLine: number): Chunk[] {
  let lo = fromLine;
  let hi = toLine;
  while (lo <= hi && !lines[lo - 1].trim()) lo++;
  while (hi >= lo && !lines[hi - 1].trim()) hi--;
  if (lo > hi) return [];

  const full = lines.slice(lo - 1, hi).join("\n");
  if (full.length <= MAX_CHUNK_CHARS) {
    return [{ text: full, startLine: lo, endLine: hi }];
  }

  const out: Chunk[] = [];
  let start = lo;
  while (start <= hi) {
    while (start <= hi && !lines[start - 1].trim()) start++;
    if (start > hi) break;

    if (lines[start - 1].length > MAX_CHUNK_CHARS) {
      out.push({
        text: lines[start - 1].slice(0, MAX_CHUNK_CHARS),
        startLine: start,
        endLine: start,
      });
      start++;
      continue;
    }

    let end = start;
    let chars = lines[start - 1].length;
    let lastBlank = -1;
    while (end < hi && chars + lines[end].length + 1 <= MAX_CHUNK_CHARS) {
      chars += lines[end].length + 1;
      end++;
      if (!lines[end - 1].trim() && chars >= MAX_CHUNK_CHARS / 2) lastBlank = end;
    }

    let chunkEnd = end < hi && lastBlank > start ? lastBlank - 1 : end;
    while (chunkEnd > start && !lines[chunkEnd - 1].trim()) chunkEnd--;
    out.push({
      text: lines.slice(start - 1, chunkEnd).join("\n"),
      startLine: start,
      endLine: chunkEnd,
    });
    if (end >= hi) break;

    // 2-line overlap capped at ~200 chars, always strictly advancing start.
    let next = chunkEnd + 1;
    let overlapChars = 0;
    for (
      let n = 0;
      n < 2 && next > start + 1 && overlapChars + lines[next - 2].length <= 200;
      n++
    ) {
      next--;
      overlapChars += lines[next - 1].length + 1;
    }
    start = Math.max(start + 1, next);
  }
  return out;
}

/** Line- and section-aware chunker preserving exact 1-indexed line ranges for windowText. */
export function chunkDocument(kind: string, text: string): Chunk[] {
  if (SKIP_INDEX_KINDS.has(kind) || !text.trim()) return [];
  const lines = text.split("\n");
  if (kind === "drafts" || kind === "rfcs") {
    const headings = sections(text);
    if (headings.length) {
      const chunks: Chunk[] =
        headings[0].line > 1 ? chunkRange(lines, 1, headings[0].line - 1) : [];
      for (let i = 0; i < headings.length; i++) {
        const to = i + 1 < headings.length ? headings[i + 1].line - 1 : lines.length;
        chunks.push(...chunkRange(lines, headings[i].line, to));
      }
      return chunks;
    }
  }
  return chunkRange(lines, 1, lines.length);
}

/** Build a Vectorize metadata filter strictly from schema-validated Filters fields. */
export function buildVectorFilter(filters: Filters): VectorizeVectorMetadataFilter | undefined {
  const filter: VectorizeVectorMetadataFilter = {};
  if (filters.kind) filter.kind = { $eq: filters.kind };
  if (filters.file && !/[*?[\]]/.test(filters.file)) filter.document = { $eq: filters.file };
  const gte = dateToNumber(filters.since);
  const lte = dateToNumber(filters.until);
  if (gte !== undefined || lte !== undefined) {
    filter.date = {
      ...(gte !== undefined ? { $gte: gte } : {}),
      ...(lte !== undefined ? { $lte: lte } : {}),
    };
  }
  return Object.keys(filter).length ? filter : undefined;
}

/** Cached passage embedding via SharedFetch (used for indexing and topic clustering). */
export async function embed(env: Env, texts: string[]) {
  return fetchClient(env, "embeddings-v1").embeddings(texts);
}

const QUERY_CACHE_MAX = 256;
const queryEmbedCache = new Map<string, number[]>();

export function clearQueryEmbeddingCache() {
  queryEmbedCache.clear();
}

function lruGet(key: string): number[] | undefined {
  const hit = queryEmbedCache.get(key);
  if (!hit) return undefined;
  queryEmbedCache.delete(key);
  queryEmbedCache.set(key, hit);
  return hit;
}

function lruSet(key: string, vec: number[]) {
  if (queryEmbedCache.has(key)) queryEmbedCache.delete(key);
  else if (queryEmbedCache.size >= QUERY_CACHE_MAX) {
    const oldest = queryEmbedCache.keys().next().value;
    if (oldest !== undefined) queryEmbedCache.delete(oldest);
  }
  queryEmbedCache.set(key, vec);
}

async function runEmbed(env: Env, text: string, timeoutMs = EMBED_TIMEOUT_MS): Promise<number[]> {
  if (!env.AI) throw new Error("Workers AI is not configured");
  const cacheKey = `${model}:${POOLING}:${text}`;
  const mem = lruGet(cacheKey);
  if (mem) return mem;
  const edge =
    typeof caches !== "undefined" ? (caches as unknown as { default?: Cache }).default : undefined;
  let edgeReq: Request | undefined;
  if (edge) {
    try {
      const digest = await hash(cacheKey);
      edgeReq = new Request(`https://edge-cache.ietf-mcp.internal/embed/${digest}`, {
        method: "GET",
      });
      const hit = await edge.match(edgeReq);
      if (hit) {
        const buf = await hit.arrayBuffer();
        if (buf.byteLength === 384 * 4) {
          const vec = Array.from(new Float32Array(buf));
          lruSet(cacheKey, vec);
          return vec;
        }
      }
    } catch {
      // Edge cache is best-effort; fall through to Workers AI.
    }
  }
  const result = await withTimeout(
    env.AI.run(model, { text: [text], pooling: POOLING }),
    timeoutMs,
  );
  const vector = "data" in result ? result.data?.[0] : undefined;
  if (!Array.isArray(vector) || vector.length !== 384 || vector.some((v) => !Number.isFinite(v)))
    throw new Error("Invalid embedding vector");
  lruSet(cacheKey, vector);
  if (edge && edgeReq) {
    try {
      await edge.put(
        edgeReq,
        new Response(new Float32Array(vector).buffer, {
          status: 200,
          headers: {
            "Cache-Control": "public, max-age=86400",
            "Content-Type": "application/octet-stream",
          },
        }),
      );
    } catch {
      // Best-effort edge cache write.
    }
  }
  return vector;
}

/** Direct query embedding (bypasses singleton SharedFetch DO) with BGE prefix + CLS pooling. */
export function embedQuery(
  env: Env,
  query: string,
  timeoutMs = EMBED_TIMEOUT_MS,
): Promise<number[]> {
  return runEmbed(env, (QUERY_PREFIX + query).slice(0, 1800), timeoutMs);
}

/** Direct passage-to-passage embedding (e.g. find_related): CLS pooling, no query prefix. */
export function embedPassageQuery(
  env: Env,
  passage: string,
  timeoutMs = EMBED_TIMEOUT_MS,
): Promise<number[]> {
  return runEmbed(env, passage.slice(0, 1500), timeoutMs);
}

export type IndexableDoc = {
  id: string;
  kind: string;
  text: string;
  date?: string;
  hash: string;
};

export const ROUTER_NAMESPACE = "_router";

export type RouterEntry = {
  kind: string;
  label: string;
  text: string;
};

/** Upsert compact per-corpus routing vectors into the shared `_router` namespace for semantic which_corpus. */
export async function indexCorpusRouter(
  env: Env,
  corpus: string,
  entries: RouterEntry[],
  prevSlots = 0,
): Promise<number> {
  if (!env.VECTORS || !env.AI || env.EMBEDDINGS !== "on") return 0;
  const capped = entries.slice(0, 12);
  if (capped.length) {
    const values = await embed(
      env,
      capped.map((e) => e.text.slice(0, 1200)),
    );
    await env.VECTORS.upsert(
      await Promise.all(
        capped.map(async (e, i) => ({
          id: await hash(`${ROUTER_NAMESPACE}:${corpus}:${i}`),
          namespace: ROUTER_NAMESPACE,
          values: values[i],
          metadata: {
            corpus,
            kind: e.kind,
            label: e.label.slice(0, 200),
          },
        })),
      ),
    );
  }
  if (prevSlots > capped.length) {
    const staleIds = await Promise.all(
      Array.from({ length: prevSlots - capped.length }, (_, k) =>
        hash(`${ROUTER_NAMESPACE}:${corpus}:${capped.length + k}`),
      ),
    );
    for (let start = 0; start < staleIds.length; start += 100)
      await env.VECTORS.deleteByIds(staleIds.slice(start, start + 100));
  }
  return capped.length;
}

export type VectorChunkRow = {
  vid: string;
  id: string;
  hash: string;
  startLine: number;
  endLine: number;
};

export async function indexDocuments(
  env: Env,
  corpus: string,
  docs: IndexableDoc[],
  onPrepared?: (counts: Map<string, number>, chunkRows: VectorChunkRow[]) => void,
): Promise<Map<string, number>> {
  const counts = new Map<string, number>();
  if (!env.VECTORS || !env.AI || env.EMBEDDINGS !== "on" || !docs.length) return counts;
  const entries: {
    vid: string;
    doc: IndexableDoc;
    chunk: Chunk;
    index: number;
    numDate?: number;
  }[] = [];
  for (const doc of docs) {
    const chunks = chunkDocument(doc.kind, doc.text);
    counts.set(doc.id, chunks.length);
    const numDate = dateToNumber(doc.date);
    const vids = await Promise.all(chunks.map((_, i) => vectorId(corpus, doc.id, doc.hash, i)));
    for (let i = 0; i < chunks.length; i++)
      entries.push({ vid: vids[i], doc, chunk: chunks[i], index: i, numDate });
  }
  const chunkRows: VectorChunkRow[] = entries.map((e) => ({
    vid: e.vid,
    id: e.doc.id,
    hash: e.doc.hash,
    startLine: e.chunk.startLine,
    endLine: e.chunk.endLine,
  }));
  // Persist intended chunk counts & vid mappings BEFORE the first Vectorize upsert so mid-batch failures sweep cleanly.
  onPrepared?.(counts, chunkRows);
  const EMBED_BATCH = 64;
  const UPSERT_BATCH = 128;
  const pendingUpserts: VectorizeVector[] = [];
  const flushUpserts = async () => {
    while (pendingUpserts.length) {
      await env.VECTORS!.upsert(pendingUpserts.splice(0, UPSERT_BATCH));
    }
  };
  for (let start = 0; start < entries.length; start += EMBED_BATCH * 2) {
    const slice1 = entries.slice(start, start + EMBED_BATCH);
    const slice2 = entries.slice(start + EMBED_BATCH, start + EMBED_BATCH * 2);
    const slices = slice2.length ? [slice1, slice2] : [slice1];
    const embedded = await Promise.all(
      slices.map((batch) =>
        embed(
          env,
          batch.map((e) => e.chunk.text),
        ),
      ),
    );
    for (let s = 0; s < slices.length; s++) {
      const batch = slices[s];
      const values = embedded[s];
      for (let i = 0; i < batch.length; i++) {
        const e = batch[i];
        pendingUpserts.push({
          id: e.vid,
          namespace: corpus,
          values: values[i],
          metadata: {
            document: e.doc.id,
            hash: e.doc.hash,
            kind: e.doc.kind,
            startLine: e.chunk.startLine,
            endLine: e.chunk.endLine,
            ...(e.numDate !== undefined ? { date: e.numDate } : {}),
          },
        });
      }
    }
    if (pendingUpserts.length >= UPSERT_BATCH) await flushUpserts();
  }
  await flushUpserts();
  return counts;
}
