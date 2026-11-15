import { connect } from "cloudflare:sockets";
import PostalMime from "postal-mime";
import type { Document, Task } from "./domain";
import { fetchClient, type Env } from "./env";

export type MailResult = {
  docs: Document[];
  next: number | null;
  epoch: string;
};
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
  let pending = new Uint8Array(0),
    tag = 0;
  async function fill() {
    const result = await reader.read();
    if (result.done) throw new Error("IMAP connection closed unexpectedly");
    const combined = new Uint8Array(pending.length + result.value.length);
    combined.set(pending);
    combined.set(result.value, pending.length);
    pending = combined;
    if (pending.length > 8 * 1024 * 1024)
      throw new Error("IMAP response exceeds limit");
  }
  async function line() {
    while (true) {
      const end = pending.indexOf(10);
      if (end >= 0) {
        const value = new TextDecoder().decode(pending.slice(0, end + 1));
        pending = pending.slice(end + 1);
        return value;
      }
      await fill();
    }
  }
  async function command(text: string) {
    const id = `A${++tag}`;
    await writer.write(new TextEncoder().encode(`${id} ${text}\r\n`));
    const lines: string[] = [],
      literals: { header: string; bytes: Uint8Array }[] = [];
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
        while (pending.length < length) await fill();
        literals.push({ header: value, bytes: pending.slice(0, length) });
        pending = pending.slice(length);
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
      const uid = Number(literal.header.match(/UID (\d+)/)?.[1]);
      if (!batch.includes(uid)) throw new Error("Unexpected IMAP UID");
      const mail = await PostalMime.parse(literal.bytes);
      const id = mail.messageId ?? `${list}/${epoch}/${uid}`;
      const refs = mail.references?.split(/\s+/) ?? [];
      const archived = mail.headers
        .find((h) => h.key === "archived-at")
        ?.value.replace(/[<>]/g, "");
      docs.push({
        id: `threads/${list}/${id}`,
        kind: "threads",
        title: mail.subject ?? "(no subject)",
        text: mail.text ?? mail.html ?? "",
        url:
          archived ??
          `https://mailarchive.ietf.org/arch/browse/${list}/?q=${encodeURIComponent(id)}`,
        author: `${mail.from?.name ?? ""} <${mail.from?.address ?? ""}>`,
        date: mail.date ? new Date(mail.date).toISOString() : "",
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
    await socket.close();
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
