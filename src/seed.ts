import type { Document } from "./domain";
import { roleTagsFromText } from "./people";

/** Prebuilt corpora published by ietf-llm; the schema generation must match the parser below. */
export const SEED = "https://seed-store.mnot.net/v11";
export const SEED_SCHEMA = 11;
const MAX_FILE = 1_900_000;

/** Chunk queue over a byte stream that can skip large entries without buffering them. */
class Bytes {
  private chunks: Uint8Array[] = [];
  private size = 0;
  private reader: ReadableStreamDefaultReader<Uint8Array>;
  constructor(reader: ReadableStreamDefaultReader<Uint8Array>) {
    this.reader = reader;
  }
  private async more() {
    const r = await this.reader.read();
    if (r.done) return false;
    this.chunks.push(r.value);
    this.size += r.value.length;
    return true;
  }
  private consume(n: number, out?: Uint8Array) {
    let done = 0;
    while (done < n) {
      const c = this.chunks[0];
      const k = Math.min(c.length, n - done);
      out?.set(c.subarray(0, k), done);
      done += k;
      if (k === c.length) this.chunks.shift();
      else this.chunks[0] = c.subarray(k);
    }
    this.size -= n;
  }
  async take(n: number) {
    while (this.size < n) if (!(await this.more())) throw new Error("Truncated seed archive");
    const out = new Uint8Array(n);
    this.consume(n, out);
    return out;
  }
  async skip(n: number) {
    while (n > 0) {
      if (!this.size && !(await this.more())) throw new Error("Truncated seed archive");
      const k = Math.min(this.size, n);
      this.consume(k);
      n -= k;
    }
  }
  async drain() {
    while (await this.more()) {
      this.chunks = [];
      this.size = 0;
    }
  }
  cancel() {
    return this.reader.cancel();
  }
}

const decoder = new TextDecoder();
const field = (h: Uint8Array, a: number, b: number) =>
  decoder.decode(h.subarray(a, b)).replace(/\0[\s\S]*$/, "");

function pax(body: Uint8Array) {
  const out: Record<string, string> = {};
  let at = 0;
  while (at < body.length) {
    const space = body.indexOf(0x20, at);
    const length = Number(decoder.decode(body.subarray(at, space)));
    if (!Number.isSafeInteger(length) || length <= 0) break;
    const record = decoder.decode(body.subarray(space + 1, at + length - 1));
    const eq = record.indexOf("=");
    out[record.slice(0, eq)] = record.slice(eq + 1);
    at += length;
  }
  return out;
}

/**
 * Regular files of a tar stream (ustar, PAX and GNU long names). `want` sees each
 * entry's index, path and size; unwanted bodies are skipped, not buffered.
 */
export async function* tarFiles(
  stream: ReadableStream<Uint8Array>,
  want: (index: number, path: string, size: number) => boolean,
) {
  const bytes = new Bytes(stream.getReader());
  let extended: Record<string, string> = {};
  let longName = "";
  let index = 0;
  try {
    while (true) {
      const header = await bytes.take(512);
      if (header.every((b) => b === 0)) break;
      const size = parseInt(field(header, 124, 136).trim() || "0", 8);
      if (!Number.isSafeInteger(size) || size < 0) throw new Error("Invalid seed archive entry");
      const type = String.fromCharCode(header[156] || 48);
      const padding = (512 - (size % 512)) % 512;
      if (type === "x" || type === "g" || type === "L") {
        if (size > 1_000_000) throw new Error("Oversized seed archive header");
        const body = await bytes.take(size);
        await bytes.skip(padding);
        if (type === "x") extended = pax(body);
        if (type === "L") longName = field(body, 0, body.length);
        continue;
      }
      const prefix = field(header, 345, 500);
      const path =
        extended.path ?? (longName || (prefix ? `${prefix}/` : "") + field(header, 0, 100));
      extended = {};
      longName = "";
      const current = index++;
      if ((type === "0" || type === "\0") && want(current, path, size)) {
        const text = decoder.decode(await bytes.take(size));
        await bytes.skip(padding);
        yield { index: current, path, text };
      } else await bytes.skip(size + padding);
    }
    await bytes.drain();
  } finally {
    await bytes.cancel().catch(() => {});
  }
}

/** Seed paths worth importing: text records under files/ and the topic map. */
export function seedWanted(path: string, size: number) {
  if (size > MAX_FILE || path.includes("..")) return false;
  if (path === "topics.json") return true;
  if (!path.startsWith("files/") || path.startsWith("files/github/")) return false;
  return /\.(md|txt)$/.test(path);
}

const line = (text: string, label: string) =>
  new RegExp(`^\\*\\*${label}:\\*\\*\\s*(.+?)\\s*$`, "m").exec(text)?.[1];
const meetingDate = (m: string) => {
  const d = /(\d{4})(\d{2})(\d{2})/.exec(m);
  return d ? `${d[1]}-${d[2]}-${d[3]}` : undefined;
};

/** Map one seed file to records in this worker's document model. */
export function seedDocuments(corpus: string, path: string, text: string): Document[] {
  const base = { metadata: { seed: path } };
  if (path === "topics.json") {
    const data = JSON.parse(text) as {
      clusters?: {
        label?: string;
        terms?: string[];
        exemplars?: string[];
        size?: number;
        last_active?: string;
      }[];
    };
    return (data.clusters ?? []).map((c, i) => ({
      id: `topics/${i}`,
      kind: "topics",
      title: String(c.label ?? `Topic ${i}`),
      text: [
        `Terms: ${(c.terms ?? []).join(", ")}`,
        `Size: ${c.size ?? 0}`,
        "Exemplars:",
        ...(c.exemplars ?? []).map((e) => `- ${e}`),
      ].join("\n"),
      url: "",
      date: c.last_active,
      metadata: {
        seed: path,
        size: c.size ?? 0,
        terms: (c.terms ?? []).map(String),
        exemplars: (c.exemplars ?? []).map(String),
      },
    }));
  }
  const rel = path.slice("files/".length);
  const parts = rel.split("/");
  const title = /^# (.+)$/m.exec(text)?.[1] ?? rel;
  if (parts[0] === "threads") {
    const thread = `threads/seed/${rel.slice("threads/".length).replace(/\.md$/, "")}`;
    return text
      .split(/^### (?=\[\d+\] )/m)
      .slice(1)
      .flatMap((part) => {
        const head = /^\[(\d+)\] (\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}) — (.+)$/m.exec(part);
        if (!head) return [];
        let who = head[4].trim();
        let replyTo: string | undefined;
        const replyMatch = /\s*\(reply to \[(\d+)\]\)\s*$/.exec(who);
        if (replyMatch) {
          replyTo = `${thread}/${replyMatch[1]}`;
          who = who.slice(0, replyMatch.index).trim();
        }
        let roleText = "";
        const roleMatch = /\s*\(([^()]+)\)\s*$/.exec(who);
        if (roleMatch) {
          roleText = roleMatch[1].trim();
          who = who.slice(0, roleMatch.index).trim();
        }
        const roleTags = roleText ? roleTagsFromText(roleText) : [];
        return [
          {
            id: `${thread}/${head[1]}`,
            kind: "threads",
            title,
            text: part.slice(part.indexOf("\n") + 1).trim(),
            url: /_Archived-At:_\s*(\S+)/.exec(part)?.[1] ?? "",
            date: `${head[2]}T${head[3]}:00Z`,
            author: who,
            thread,
            ...(replyTo ? { replyTo } : {}),
            ...(roleTags.length ? { labels: roleTags } : {}),
            metadata: {
              seed: path,
              ...(roleText ? { role: roleText, roles: roleTags } : {}),
            },
          },
        ];
      });
  }
  if (parts[0] === "drafts") {
    const name = parts[1].replace(/\.txt$/, "");
    return [
      {
        id: `drafts/${name}`,
        kind: "drafts",
        title: name,
        text,
        url: `https://www.ietf.org/archive/id/${name}.txt`,
        ...base,
      },
    ];
  }
  if (parts[0] === "issues" || parts[0] === "pulls") {
    const opened = /^\*\*Opened by:\*\*\s*(.+?) on (\d{4}-\d{2}-\d{2})/m.exec(text);
    let author = opened?.[1]?.trim();
    let roleText = "";
    if (author) {
      const roleMatch = /\s*\(([^()]+)\)\s*$/.exec(author);
      if (roleMatch) {
        roleText = roleMatch[1].trim();
        author = author.slice(0, roleMatch.index).trim();
      }
    }
    const roleTags = roleText ? roleTagsFromText(roleText) : [];
    return [
      {
        id: `${parts[0]}/seed/${rel.slice(parts[0].length + 1).replace(/\.md$/, "")}`,
        kind: parts[0],
        title,
        text,
        url: line(text, "URL") ?? "",
        date: opened?.[2],
        author,
        state: line(text, "State")?.toLowerCase(),
        labels:
          line(text, "Labels")
            ?.split(",")
            .map((l) => l.trim())
            .filter(Boolean) ?? [],
        metadata: {
          seed: path,
          ...(roleText ? { role: roleText, roles: roleTags } : {}),
        },
      },
    ];
  }
  if (parts[0] === "meetings") {
    const file = parts.at(-1)!.replace(/\.(md|txt)$/, "");
    // meetings/<meeting>/<polls|slides|transcripts>/<file> or meetings/<meeting>/<file>
    const kind =
      parts.length > 3
        ? parts[2]
        : file === "minutes"
          ? "minutes"
          : file === "agenda"
            ? "agenda"
            : file;
    return [
      {
        id: `meetings/seed/${rel.slice("meetings/".length)}`,
        kind,
        title: `${parts[1]} ${file}`,
        text,
        url: line(text, "Source") ?? "",
        date: meetingDate(file) ?? meetingDate(parts[1]),
        ...base,
      },
    ];
  }
  if (rel === "charter.txt")
    return [
      {
        id: `charters/${corpus}`,
        kind: "charters",
        title,
        text,
        url: `https://datatracker.ietf.org/group/${corpus}/about/`,
        ...base,
      },
    ];
  return [
    {
      id: rel.replace(/\.(md|txt)$/, ""),
      kind: parts.length > 1 ? parts[0] : "groups",
      title,
      text,
      url: "",
      ...base,
    },
  ];
}
