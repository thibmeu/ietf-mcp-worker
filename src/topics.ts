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
const dot = (a: Float32Array, b: Float32Array) => {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i] * b[i];
  return s;
};
function normalize(v: Float32Array) {
  const n = Math.sqrt(dot(v, v)) || 1;
  return v.map((x) => x / n);
}

export const clusterCount = (n: number) =>
  Math.max(1, Math.min(40, Math.round(Math.sqrt(n / 2))));

/** Spherical k-means with k-means++ seeding. Returns a cluster index per vector. */
export function kmeans(input: Float32Array[], k: number, iterations = 20) {
  const vectors = input.map(normalize);
  const n = vectors.length;
  k = Math.min(k, n);
  if (!k) return [];
  const rand = random(42);
  const centroids = [vectors[Math.floor(rand() * n)]];
  const distance = vectors.map((v) => 1 - dot(v, centroids[0]));
  while (centroids.length < k) {
    const total = distance.reduce((a, b) => a + Math.max(0, b), 0);
    let pick = rand() * total,
      chosen = n - 1;
    for (let i = 0; i < n; i++) {
      pick -= Math.max(0, distance[i]);
      if (pick <= 0) {
        chosen = i;
        break;
      }
    }
    centroids.push(vectors[chosen]);
    for (let i = 0; i < n; i++)
      distance[i] = Math.min(distance[i], 1 - dot(vectors[i], vectors[chosen]));
  }
  const assignment = new Array<number>(n).fill(-1);
  for (let round = 0; round < iterations; round++) {
    let moved = false;
    for (let i = 0; i < n; i++) {
      let best = 0,
        score = -Infinity;
      for (let c = 0; c < k; c++) {
        const s = dot(vectors[i], centroids[c]);
        if (s > score) {
          score = s;
          best = c;
        }
      }
      if (assignment[i] !== best) {
        assignment[i] = best;
        moved = true;
      }
    }
    if (!moved) break;
    for (let c = 0; c < k; c++) {
      const sum = new Float32Array(vectors[0].length);
      let members = 0;
      for (let i = 0; i < n; i++)
        if (assignment[i] === c) {
          members++;
          for (let d = 0; d < sum.length; d++) sum[d] += vectors[i][d];
        }
      if (members) centroids[c] = normalize(sum);
    }
  }
  return assignment;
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

/** TF-IDF terms that distinguish a cluster's titles from the whole corpus. */
export function topTerms(cluster: string[], all: string[], count = 5) {
  const df = new Map<string, number>();
  for (const t of all)
    for (const w of new Set(words(t))) df.set(w, (df.get(w) ?? 0) + 1);
  const tf = new Map<string, number>();
  for (const t of cluster)
    for (const w of new Set(words(t))) tf.set(w, (tf.get(w) ?? 0) + 1);
  return [...tf]
    .map(
      ([w, f]) => [w, f * Math.log(1 + all.length / (df.get(w) ?? 1))] as const,
    )
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, count)
    .map(([w]) => w);
}

export function topicDocuments(
  units: Unit[],
  assignment: number[],
): Document[] {
  const all = units.map((u) => u.title);
  const groups = new Map<number, Unit[]>();
  assignment.forEach((c, i) =>
    groups.set(c, [...(groups.get(c) ?? []), units[i]]),
  );
  return [...groups.values()]
    .sort((a, b) => b.length - a.length)
    .map((members, i) => {
      members.sort((a, b) => b.date.localeCompare(a.date));
      const terms = topTerms(
        members.map((m) => m.title),
        all,
      );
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
