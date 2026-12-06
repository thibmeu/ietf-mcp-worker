import { hash, sections, type Filters } from "./domain";
import { fetchClient, type Env } from "./env";

export const model = "@cf/baai/bge-small-en-v1.5" as const;
export const POOLING = "cls" as const;
export const QUERY_PREFIX =
  "Represent this sentence for searching relevant passages: ";
export const MAX_CHUNK_CHARS = 1200;
export const MAX_TOPK = 50;
export const SKIP_INDEX_KINDS = new Set([
  "people",
  "topics",
  "pulls",
  "digests",
]);

export type Chunk = { text: string; startLine: number; endLine: number };

/** Convert leading YYYY-MM-DD of an ISO date string to numeric YYYYMMDD for Vectorize range filters. */
export function dateToNumber(date?: string): number | undefined {
  const m = date ? /^(\d{4})-(\d{2})-(\d{2})/.exec(date) : null;
  return m ? Number(m[1] + m[2] + m[3]) : undefined;
}

/** Raw 64-byte SHA-256 hex vector ID (Vectorize's exact ID limit; never add a prefix). */
export function vectorId(
  corpus: string,
  id: string,
  contentHash: string,
  chunkIndex: number,
) {
  return hash(`${corpus}:${id}:${contentHash}:${chunkIndex}`);
}

function chunkRange(
  lines: string[],
  fromLine: number,
  toLine: number,
): Chunk[] {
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
      if (!lines[end - 1].trim() && chars >= MAX_CHUNK_CHARS / 2)
        lastBlank = end;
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
        const to =
          i + 1 < headings.length ? headings[i + 1].line - 1 : lines.length;
        chunks.push(...chunkRange(lines, headings[i].line, to));
      }
      return chunks;
    }
  }
  return chunkRange(lines, 1, lines.length);
}

/** Build a Vectorize metadata filter strictly from schema-validated Filters fields. */
export function buildVectorFilter(
  filters: Filters,
): VectorizeVectorMetadataFilter | undefined {
  const filter: VectorizeVectorMetadataFilter = {};
  if (filters.kind) filter.kind = { $eq: filters.kind };
  if (filters.file && !/[*?[\]]/.test(filters.file))
    filter.document = { $eq: filters.file };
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

async function runEmbed(env: Env, text: string): Promise<number[]> {
  if (!env.AI) throw new Error("Workers AI is not configured");
  const result = await env.AI.run(model, { text: [text], pooling: POOLING });
  const vector = "data" in result ? result.data?.[0] : undefined;
  if (
    !Array.isArray(vector) ||
    vector.length !== 384 ||
    vector.some((v) => !Number.isFinite(v))
  )
    throw new Error("Invalid embedding vector");
  return vector;
}

/** Direct query embedding (bypasses singleton SharedFetch DO) with BGE prefix + CLS pooling. */
export function embedQuery(env: Env, query: string): Promise<number[]> {
  return runEmbed(env, (QUERY_PREFIX + query).slice(0, 1800));
}

/** Direct passage-to-passage embedding (e.g. find_related): CLS pooling, no query prefix. */
export function embedPassageQuery(
  env: Env,
  passage: string,
): Promise<number[]> {
  return runEmbed(env, passage.slice(0, 1500));
}

export async function indexDocument(
  env: Env,
  corpus: string,
  doc: { id: string; kind: string; text: string; date?: string; hash: string },
): Promise<number> {
  if (!env.VECTORS || !env.AI || env.EMBEDDINGS !== "on") return 0;
  const chunks = chunkDocument(doc.kind, doc.text);
  if (!chunks.length) return 0;
  const numDate = dateToNumber(doc.date);
  for (let start = 0; start < chunks.length; start += 32) {
    const batch = chunks.slice(start, start + 32);
    const values = await embed(
      env,
      batch.map((c) => c.text),
    );
    await env.VECTORS.upsert(
      await Promise.all(
        batch.map(async (c, i) => ({
          id: await vectorId(corpus, doc.id, doc.hash, start + i),
          namespace: corpus,
          values: values[i],
          metadata: {
            document: doc.id,
            hash: doc.hash,
            kind: doc.kind,
            startLine: c.startLine,
            endLine: c.endLine,
            ...(numDate !== undefined ? { date: numDate } : {}),
          },
        })),
      ),
    );
  }
  return chunks.length;
}
