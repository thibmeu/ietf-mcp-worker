import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const base = process.env.IETF_MCP_URL ?? "http://localhost:8787/mcp";
const headers: Record<string, string> = {};
if (process.env.CF_ACCESS_JWT)
  headers["Cf-Access-Jwt-Assertion"] = process.env.CF_ACCESS_JWT;
if (process.env.CF_ACCESS_CLIENT_ID && process.env.CF_ACCESS_CLIENT_SECRET) {
  headers["CF-Access-Client-Id"] = process.env.CF_ACCESS_CLIENT_ID;
  headers["CF-Access-Client-Secret"] = process.env.CF_ACCESS_CLIENT_SECRET;
}
const hasAccess = Object.keys(headers).length > 0;
const client = new Client({ name: "ietf-smoke", version: "0.1.0" });
const url = new URL(base);
url.pathname = "/mcp/classic";
await client.connect(
  new StreamableHTTPClientTransport(url, {
    requestInit: { headers },
  }),
);
async function call(name: string, args: Record<string, unknown>) {
  const response = await client.callTool({ name, arguments: args });
  assert(!response.isError, JSON.stringify(response));
  return JSON.parse((response.content as { text: string }[])[0].text);
}
try {
  if (hasAccess) {
    await call("start_gather", { name: "http-caching", rfcs: [9111] });
    for (let i = 0; i < 20; i++) {
      const status = await call("gather_status", { corpus: "http-caching" });
      assert.notEqual(status.job.state, "failed", JSON.stringify(status));
      if (status.job.state === "done") break;
      await new Promise((resolve) => setTimeout(resolve, 3000));
    }
  }
  const overview = await call("overview", { corpus: "http-caching" });
  assert(overview.version);
  const search = await call("search_corpus", {
    corpus: "http-caching",
    query: "cache",
    limit: 3,
  });
  assert(search.items.length > 0);
  const read = await call("read_file_section", {
    corpus: "http-caching",
    id: "rfcs/rfc9111",
    section: "outline",
  });
  assert(read.outline.length > 0);
  const codeClient = new Client({ name: "ietf-smoke-code", version: "0.1.0" });
  await codeClient.connect(
    new StreamableHTTPClientTransport(new URL(base), {
      requestInit: { headers },
    }),
  );
  let hasCode = false;
  let code: number;
  try {
    hasCode = (await codeClient.listTools()).tools.some(
      (tool) => tool.name === "execute",
    );
    if (hasCode) {
      const res = await codeClient.callTool({
        name: "execute",
        arguments: {
          code: "async () => { const r = await ietf.call('count', {corpus:'http-caching'}); return r.count; }",
        },
      });
      assert(!res.isError, JSON.stringify(res));
      code = JSON.parse((res.content as { text: string }[])[0].text);
    } else {
      code = (await call("count", { corpus: "http-caching" })).count;
    }
  } finally {
    await codeClient.close();
  }
  assert.equal(code, 1);
  console.log(
    JSON.stringify(
      {
        passed: true,
        endpoint: base,
        version: overview.version,
        documents: code,
        codeMode: hasCode,
        sections: read.outline.length,
        searchMode: search.mode,
      },
      null,
      2,
    ),
  );
} finally {
  await client.close();
}
