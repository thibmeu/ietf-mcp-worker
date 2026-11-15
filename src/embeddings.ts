import { hash } from "./domain";
import { fetchClient, type Env } from "./env";
export const model = "@cf/baai/bge-small-en-v1.5" as const;
export function passages(text: string) {
  const result: { text: string; offset: number }[] = [];
  for (let offset = 0; offset < text.length; offset += 900)
    result.push({ text: text.slice(offset, offset + 1000), offset });
  return result;
}
export async function embed(env: Env, texts: string[]) {
  return fetchClient(env, "embeddings-v1").embeddings(texts);
}
export async function indexDocument(
  env: Env,
  corpus: string,
  id: string,
  text: string,
  contentHash: string,
) {
  if (!env.VECTORS || !env.AI || env.EMBEDDINGS !== "on") return;
  const chunks = passages(text);
  for (let start = 0; start < chunks.length; start += 32) {
    const batch = chunks.slice(start, start + 32);
    const values = await embed(
      env,
      batch.map((x) => x.text),
    );
    await env.VECTORS.upsert(
      await Promise.all(
        batch.map(async (p, i) => ({
          id: await hash(`${corpus}:${id}:${contentHash}:${p.offset}`),
          namespace: corpus,
          values: values[i],
          metadata: { document: id, hash: contentHash, offset: p.offset },
        })),
      ),
    );
  }
}
