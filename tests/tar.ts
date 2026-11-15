const encoder = new TextEncoder();

function header(name: string, size: number, type: string) {
  const h = new Uint8Array(512);
  h.set(encoder.encode(name.slice(0, 100)), 0);
  h.set(encoder.encode(size.toString(8).padStart(11, "0") + "\0"), 124);
  h[156] = type.charCodeAt(0);
  h.set(encoder.encode("ustar\0"), 257);
  return h;
}
const padded = (bytes: Uint8Array<ArrayBuffer>) => {
  const out = new Uint8Array(Math.ceil(bytes.length / 512) * 512);
  out.set(bytes);
  return out;
};

/** A PAX tar archive like Python's tarfile writes: long paths go in an `x` header. */
export function tar(entries: [string, string][]) {
  const blocks: Uint8Array[] = [];
  for (const [name, text] of entries) {
    if (name.length > 100) {
      const rest = ` path=${name}\n`;
      let length = rest.length;
      while (`${length}${rest}`.length !== length)
        length = `${length}${rest}`.length;
      const record = encoder.encode(`${length}${rest}`);
      blocks.push(header("././@PaxHeader", record.length, "x"), padded(record));
    }
    const body = encoder.encode(text);
    blocks.push(header(name, body.length, "0"), padded(body));
  }
  blocks.push(new Uint8Array(1024));
  const out = new Uint8Array(blocks.reduce((n, b) => n + b.length, 0));
  let at = 0;
  for (const b of blocks) {
    out.set(b, at);
    at += b.length;
  }
  return out;
}

export async function gzip(bytes: Uint8Array<ArrayBuffer>) {
  return new Uint8Array(
    await new Response(
      new Blob([bytes]).stream().pipeThrough(new CompressionStream("gzip")),
    ).arrayBuffer(),
  );
}

export async function sha256(bytes: Uint8Array<ArrayBuffer>) {
  return [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))]
    .map((x) => x.toString(16).padStart(2, "0"))
    .join("");
}
