import type { Env } from "./env";

export const HTML_CSP =
  "default-src 'none'; script-src 'self'; style-src 'self' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; form-action 'self'; frame-ancestors 'none'";

const MCP_CORS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers":
    "Content-Type, Accept, Authorization, Cf-Access-Jwt-Assertion, Mcp-Session-Id, Mcp-Protocol-Version",
  "Access-Control-Expose-Headers": "Mcp-Session-Id, Mcp-Protocol-Version",
  "Access-Control-Max-Age": "86400",
};

const PROBLEM_TITLES: Record<number, string> = {
  400: "Bad Request",
  401: "Unauthorized",
  403: "Forbidden",
  404: "Not Found",
  405: "Method Not Allowed",
  413: "Content Too Large",
  429: "Too Many Requests",
  500: "Internal Server Error",
};

export function finalize(
  response: Response,
  opts: {
    cors?: boolean;
    cache?: string;
    cdnCache?: string;
    allow?: string;
    https?: boolean;
    csp?: string;
  } = {},
): Response {
  const headers = new Headers(response.headers);
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("X-Frame-Options", "DENY");
  headers.set("Referrer-Policy", "no-referrer");
  headers.set("Content-Security-Policy", opts.csp ?? "default-src 'none'; frame-ancestors 'none'");
  if (opts.https !== false)
    headers.set("Strict-Transport-Security", "max-age=63072000; includeSubDomains");
  if (!headers.has("Cache-Control")) headers.set("Cache-Control", opts.cache ?? "no-store");
  if (opts.cdnCache) headers.set("CDN-Cache-Control", opts.cdnCache);
  if (opts.allow) headers.set("Allow", opts.allow);
  if (opts.cors) for (const [key, value] of Object.entries(MCP_CORS)) headers.set(key, value);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

/** RFC 9457 Problem Details response for HTTP-layer errors. */
export function problemResponse(
  status: number,
  detail: string,
  instance: string,
  opts: {
    head?: boolean;
    headers?: Record<string, string>;
    ext?: Record<string, unknown>;
  } = {},
): Response {
  const bytes = new TextEncoder().encode(
    JSON.stringify({
      type: "about:blank",
      title: PROBLEM_TITLES[status] ?? "Error",
      status,
      detail,
      instance,
      ...opts.ext,
    }),
  );
  return new Response(opts.head ? null : bytes, {
    status,
    headers: {
      "Content-Type": "application/problem+json",
      "Content-Length": String(bytes.byteLength),
      ...opts.headers,
    },
  });
}

export async function isOperator(env: Env, ctx?: ExecutionContext): Promise<boolean> {
  const access = ctx?.access;
  if (!access) return false;
  if (env.CF_ACCESS_AUD && access.aud !== env.CF_ACCESS_AUD) return false;
  try {
    const identity = await access.getIdentity();
    if (!identity) return false;
    if (identity.service_token_status === true) return true;
    if (!identity.email) return false;
    if (env.OPERATOR_EMAIL && identity.email.toLowerCase() !== env.OPERATOR_EMAIL.toLowerCase())
      return false;
    return true;
  } catch {
    return false;
  }
}

export async function readBoundedBody(
  request: Request,
  pathname: string,
  opts: { cors?: boolean; maxBytes?: number } = {},
): Promise<Uint8Array<ArrayBuffer> | Response> {
  const maxBytes = opts.maxBytes ?? 64000;
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (Number.isFinite(declared) && declared > maxBytes) {
    return finalize(
      problemResponse(413, "Request exceeds 64 KB.", pathname, { ext: { maxBytes } }),
      { cors: opts.cors },
    );
  }
  const reader = request.body?.getReader();
  if (!reader) {
    return finalize(problemResponse(400, "Request body required.", pathname), { cors: opts.cors });
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (true) {
    const part = await reader.read();
    if (part.done) break;
    size += part.value.byteLength;
    if (size > maxBytes) {
      await reader.cancel();
      return finalize(
        problemResponse(413, "Request exceeds 64 KB.", pathname, { ext: { maxBytes } }),
        { cors: opts.cors },
      );
    }
    chunks.push(part.value);
  }
  const body = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.length;
  }
  return body;
}
