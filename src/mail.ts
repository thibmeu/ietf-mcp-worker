import { connect } from "cloudflare:sockets";
import PostalMime from "postal-mime";
import type { Document, Task } from "./domain";
import { fetchClient, type Env } from "./env";

export type MailResult = {
  docs: Document[];
  next: number | null;
  epoch: string;
};

const LIST_FOOTER = /\n_{20,}\r?\n[\s\S]*?(?:mailing list|mailman|listinfo)/i;
const BARE_URL = /^\s*https?:\/\/\S+\s*$/;

/**
 * Trim standard mailing-list footers and trailing signatures while keeping
 * inline replies written below a signature (matching mnot/ietf-llm PR #367).
 */
export function cleanMailBody(raw: string): string {
  let text = raw.replace(/\r\n/g, "\n");
  const footer = LIST_FOOTER.exec(text);
  if (footer && footer.index > 0) text = text.slice(0, footer.index);
  const lines = text.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    if (lines[i] === "-- " || lines[i] === "--") {
      const tail = lines.slice(i + 1).filter((l) => l.trim() !== "");
      // Keep the tail if it looks like quoted/inline reply prose rather than a short signature or bare URLs.
      const hasProseReply =
        tail.some((l) => /^>/.test(l)) ||
        tail.filter((l) => !BARE_URL.test(l)).length > 6;
      if (!hasProseReply) {
        text = lines.slice(0, i).join("\n");
      }
      break;
    }
  }
  return text.trimEnd();
}

export function stripHtml(html: string): string {
  return html
    .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|li|tr|h[1-6])>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/gi, " ")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&amp;/gi, "&")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

class ChunkQueue {
  private chunks: Uint8Array[] = [];
  size = 0;
  push(chunk: Uint8Array) {
    if (!chunk.length) return;
    this.chunks.push(chunk);
    this.size += chunk.length;
  }
  take(n: number): Uint8Array {
    const out = new Uint8Array(n);
    let done = 0;
    while (done < n) {
      const c = this.chunks[0];
      const k = Math.min(c.length, n - done);
      out.set(c.subarray(0, k), done);
      done += k;
      if (k === c.length) this.chunks.shift();
      else this.chunks[0] = c.subarray(k);
    }
    this.size -= n;
    return out;
  }
  indexOfByte(byte: number): number {
    let offset = 0;
    for (const c of this.chunks) {
      const at = c.indexOf(byte);
      if (at >= 0) return offset + at;
      offset += c.length;
    }
    return -1;
  }
}

export async function readMailbox(
  list: string,
  since: string,
  after = 0,
): Promise<MailResult> {
  if (
    !/^[a-z0-9][a-z0-9._-]{0,99}$/.test(list) ||
    !/^\d{4}-\d{2}-\d{2}$/.test(since)
  )
    throw new Error("Invalid mailbox or date");
  const socket = connect(
    { hostname: "imap.ietf.org", port: 993 },
    { secureTransport: "on", allowHalfOpen: false },
  );
  const timeout = setTimeout(() => void socket.close(), 25_000);
  const reader = socket.readable.getReader(),
    writer = socket.writable.getWriter();
  const queue = new ChunkQueue();
  const decoder = new TextDecoder();
  let tag = 0;
  async function fill() {
    const result = await reader.read();
    if (result.done) throw new Error("IMAP connection closed unexpectedly");
    queue.push(result.value);
    if (queue.size > 8 * 1024 * 1024)
      throw new Error("IMAP response exceeds limit");
  }
  async function line() {
    while (true) {
      const end = queue.indexOfByte(10);
      if (end >= 0) return decoder.decode(queue.take(end + 1));
      await fill();
    }
  }
  async function command(text: string) {
    const id = `A${++tag}`;
    await writer.write(new TextEncoder().encode(`${id} ${text}\r\n`));
    const lines: string[] = [],
      literals: { header: string; trailer: string; bytes: Uint8Array }[] = [];
    let total = 0;
    while (true) {
      const value = await line();
      total += value.length;
      if (total > 8 * 1024 * 1024)
        throw new Error("IMAP command exceeds limit");
      if (value.startsWith(id + " ")) {
        if (!value.startsWith(id + " OK"))
          throw new Error(`IMAP command failed: ${value.slice(0, 200)}`);
        return { lines, literals };
      }
      lines.push(value);
      const literal = /\{(\d+)\}\r\n$/.exec(value);
      if (literal) {
        const length = Number(literal[1]);
        total += length;
        if (total > 8 * 1024 * 1024)
          throw new Error("IMAP message exceeds limit");
        while (queue.size < length) await fill();
        const bytes = queue.take(length);
        const trailer = await line();
        total += trailer.length;
        literals.push({ header: value, trailer, bytes });
      }
    }
  }
  try {
    if (!(await line()).startsWith("* OK"))
      throw new Error("Invalid IMAP greeting");
    await command(
      'LOGIN "anonymous" "ietf-mcp-worker@users.noreply.github.com"',
    );
    const selected = await command(`EXAMINE "Shared Folders/${list}"`);
    const epoch = selected.lines.join("").match(/UIDVALIDITY (\d+)/)?.[1];
    if (!epoch) throw new Error("Mailbox has no UIDVALIDITY");
    const date = new Date(since + "T00:00:00Z");
    if (Number.isNaN(date.valueOf())) throw new Error("Invalid since date");
    const formatted = `${date.getUTCDate()}-${["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][date.getUTCMonth()]}-${date.getUTCFullYear()}`;
    const search = await command(
      `UID SEARCH SINCE ${formatted} UID ${after + 1}:*`,
    );
    const uids = search.lines
      .filter((x) => x.startsWith("* SEARCH"))
      .flatMap((x) => x.slice(8).trim().split(/\s+/).map(Number))
      .filter((n) => n > after)
      .sort((a, b) => a - b);
    const batch = uids.slice(0, 50);
    if (!batch.length) return { docs: [], next: null, epoch };
    const fetched = await command(
      `UID FETCH ${batch.join(",")} (UID BODY.PEEK[])`,
    );
    const docs: Document[] = [];
    for (const literal of fetched.literals) {
      const uid = Number(
        (literal.header + " " + literal.trailer).match(/UID (\d+)/)?.[1],
      );
      if (!batch.includes(uid)) throw new Error("Unexpected IMAP UID");
      const mail = await PostalMime.parse(literal.bytes);
      const id = mail.messageId ?? `${list}/${epoch}/${uid}`;
      const refs = mail.references?.split(/\s+/).filter(Boolean) ?? [];
      const rawArchived = mail.headers
        .find((h) => h.key === "archived-at")
        ?.value.replace(/[<>]/g, "")
        .trim();
      const archived = rawArchived?.startsWith("https://mailarchive.ietf.org/")
        ? rawArchived
        : undefined;
      const parsedDate = mail.date ? new Date(mail.date) : null;
      const isoDate =
        parsedDate && !Number.isNaN(parsedDate.valueOf())
          ? parsedDate.toISOString()
          : "";
      const author = mail.from?.address
        ? `${mail.from.name ?? ""} <${mail.from.address}>`.trim()
        : (mail.from?.name ?? "");
      const body = mail.text
        ? cleanMailBody(mail.text)
        : mail.html
          ? cleanMailBody(stripHtml(mail.html))
          : "";
      docs.push({
        id: `threads/${list}/${id}`,
        kind: "threads",
        title: mail.subject ?? "(no subject)",
        text: body,
        url:
          archived ??
          `https://mailarchive.ietf.org/arch/browse/${list}/?q=${encodeURIComponent(id)}`,
        author,
        date: isoDate,
        thread: refs[0] ?? mail.inReplyTo ?? id,
        replyTo: mail.inReplyTo,
        metadata: {
          messageId: id,
          references: refs,
          list,
          uid,
          uidValidity: epoch,
        },
      });
    }
    if (docs.length !== batch.length)
      throw new Error("Incomplete IMAP batch; previous snapshot retained");
    return {
      docs,
      next: uids.length > batch.length ? batch.at(-1)! : null,
      epoch,
    };
  } finally {
    clearTimeout(timeout);
    await socket.close().catch(() => {});
  }
}

export async function fetchMail(
  task: Task,
  env: Env,
): Promise<{ docs: Document[]; tasks: Task[] }> {
  const result = await fetchClient(env, "imap.ietf.org").mail(
    task.url,
    String(task.data?.since ?? "1990-01-01"),
    Number(task.data?.after ?? 0),
  );
  if (task.data?.epoch && task.data.epoch !== result.epoch)
    throw new Error("Mailbox epoch changed during gather; retry required");
  return {
    docs: result.docs,
    tasks:
      result.next === null
        ? []
        : [
            {
              ...task,
              data: { ...task.data, after: result.next, epoch: result.epoch },
            },
          ],
  };
}
