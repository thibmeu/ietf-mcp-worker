import type { Document } from "./domain";

export type Unit = { id: string; title: string; date: string };

/** Deterministic PRNG so clustering is reproducible across gathers. */
function random(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** 8-way unrolled dot product over flat contiguous Float32Arrays. */
function dotFlat(
  a: Float32Array,
  aOff: number,
  b: Float32Array,
  bOff: number,
  dim: number,
) {
  let s0 = 0,
    s1 = 0,
    s2 = 0,
    s3 = 0;
  let i = 0;
  const limit = dim - 7;
  for (; i < limit; i += 8) {
    const ai = aOff + i,
      bi = bOff + i;
    s0 += a[ai] * b[bi] + a[ai + 4] * b[bi + 4];
    s1 += a[ai + 1] * b[bi + 1] + a[ai + 5] * b[bi + 5];
    s2 += a[ai + 2] * b[bi + 2] + a[ai + 6] * b[bi + 6];
    s3 += a[ai + 3] * b[bi + 3] + a[ai + 7] * b[bi + 7];
  }
  let s = s0 + s1 + s2 + s3;
  for (; i < dim; i++) s += a[aOff + i] * b[bOff + i];
  return s;
}

function normalizeInPlace(buf: Float32Array, off: number, dim: number) {
  let sum = 0;
  for (let i = 0; i < dim; i++) {
    const v = buf[off + i];
    sum += v * v;
  }
  const inv = 1 / (Math.sqrt(sum) || 1);
  for (let i = 0; i < dim; i++) buf[off + i] *= inv;
}

export const clusterCount = (n: number) =>
  Math.max(1, Math.min(40, Math.round(Math.sqrt(n / 2))));

/** Spherical k-means with k-means++ seeding on flat buffers. Returns a cluster index per vector. */
export function kmeans(input: Float32Array[], k: number, iterations = 20) {
  const n = input.length;
  k = Math.min(k, n);
  if (!k) return [];
  const dim = input[0].length;
  const vecs = new Float32Array(n * dim);
  for (let i = 0; i < n; i++) {
    const off = i * dim;
    vecs.set(input[i], off);
    normalizeInPlace(vecs, off, dim);
  }
  const rand = random(42);
  const centroids = new Float32Array(k * dim);
  const first = Math.floor(rand() * n);
  centroids.set(vecs.subarray(first * dim, first * dim + dim), 0);
  const distance = new Float32Array(n);
  for (let i = 0; i < n; i++)
    distance[i] = 1 - dotFlat(vecs, i * dim, centroids, 0, dim);
  for (let count = 1; count < k; count++) {
    let total = 0;
    for (let i = 0; i < n; i++) if (distance[i] > 0) total += distance[i];
    let pick = rand() * total,
      chosen = n - 1;
    for (let i = 0; i < n; i++) {
      if (distance[i] > 0) pick -= distance[i];
      if (pick <= 0) {
        chosen = i;
        break;
      }
    }
    const cOff = count * dim;
    const chosenOff = chosen * dim;
    centroids.set(vecs.subarray(chosenOff, chosenOff + dim), cOff);
    for (let i = 0; i < n; i++) {
      const d = 1 - dotFlat(vecs, i * dim, centroids, cOff, dim);
      if (d < distance[i]) distance[i] = d;
    }
  }
  const assignment = new Int32Array(n).fill(-1);
  const sums = new Float32Array(k * dim);
  const counts = new Int32Array(k);
  const minMove = Math.max(0, Math.floor(n * 0.002));
  for (let round = 0; round < iterations; round++) {
    let moved = 0;
    sums.fill(0);
    counts.fill(0);
    for (let i = 0; i < n; i++) {
      const vOff = i * dim;
      let best = 0,
        score = -Infinity;
      for (let c = 0; c < k; c++) {
        const s = dotFlat(vecs, vOff, centroids, c * dim, dim);
        if (s > score) {
          score = s;
          best = c;
        }
      }
      if (assignment[i] !== best) {
        assignment[i] = best;
        moved++;
      }
      counts[best]++;
      const sOff = best * dim;
      for (let d = 0; d < dim; d++) sums[sOff + d] += vecs[vOff + d];
    }
    if (moved <= minMove) break;
    for (let c = 0; c < k; c++) {
      if (!counts[c]) continue;
      const cOff = c * dim;
      centroids.set(sums.subarray(cOff, cOff + dim), cOff);
      normalizeInPlace(centroids, cOff, dim);
    }
  }
  return Array.from(assignment);
}

const stop = new Set(
  "a an and are as at be by for from has have in is it of on or re the to was we with this that fwd draft ietf i-d txt via".split(
    " ",
  ),
);
const words = (title: string) =>
  title
    .toLowerCase()
    .replace(/^\s*((re|fwd?|aw)\s*:\s*|\[[^\]]*\]\s*)+/g, "")
    .match(/[a-z0-9][a-z0-9-]{2,}/g)
    ?.filter((w) => !stop.has(w) && !/^\d+$/.test(w)) ?? [];

function rankTerms(
  tf: Map<string, number>,
  df: Map<string, number>,
  totalDocs: number,
  count: number,
) {
  return [...tf]
    .map(
      ([w, f]) => [w, f * Math.log(1 + totalDocs / (df.get(w) ?? 1))] as const,
    )
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, count)
    .map(([w]) => w);
}

/** TF-IDF terms that distinguish a cluster's titles from the whole corpus. */
export function topTerms(cluster: string[], all: string[], count = 5) {
  const df = new Map<string, number>();
  for (const t of all)
    for (const w of new Set(words(t))) df.set(w, (df.get(w) ?? 0) + 1);
  const tf = new Map<string, number>();
  for (const t of cluster)
    for (const w of new Set(words(t))) tf.set(w, (tf.get(w) ?? 0) + 1);
  return rankTerms(tf, df, all.length, count);
}

export function topicDocuments(
  units: Unit[],
  assignment: number[],
): Document[] {
  // Tokenize each title and build global document frequency once across all clusters.
  const df = new Map<string, number>();
  const tokenized = new Array<string[]>(units.length);
  for (let i = 0; i < units.length; i++) {
    const unique = [...new Set(words(units[i].title))];
    tokenized[i] = unique;
    for (const w of unique) df.set(w, (df.get(w) ?? 0) + 1);
  }
  const groups = new Map<number, { unit: Unit; tokens: string[] }[]>();
  for (let i = 0; i < assignment.length; i++) {
    const c = assignment[i];
    let list = groups.get(c);
    if (!list) {
      list = [];
      groups.set(c, list);
    }
    list.push({ unit: units[i], tokens: tokenized[i] });
  }
  return [...groups.values()]
    .sort((a, b) => b.length - a.length)
    .map((entries, i) => {
      entries.sort((a, b) => b.unit.date.localeCompare(a.unit.date));
      const tf = new Map<string, number>();
      for (const e of entries)
        for (const w of e.tokens) tf.set(w, (tf.get(w) ?? 0) + 1);
      const terms = rankTerms(tf, df, units.length, 5);
      const members = entries.map((e) => e.unit);
      return {
        id: `topics/${i}`,
        kind: "topics",
        title: terms.slice(0, 3).join(", ") || `Topic ${i}`,
        text: [
          `Terms: ${terms.join(", ")}`,
          `Size: ${members.length}`,
          "Members (most recent first):",
          ...members
            .slice(0, 200)
            .map((m) => `- ${m.date.slice(0, 10)} ${m.title} [${m.id}]`),
        ].join("\n"),
        url: "",
        date: members[0]?.date,
        metadata: {
          size: members.length,
          terms,
          members: members.slice(0, 500).map((m) => m.id),
          method: "spherical k-means over bge-small-en-v1.5 embeddings",
        },
      };
    });
}
