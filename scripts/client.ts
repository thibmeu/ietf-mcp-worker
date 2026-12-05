#!/usr/bin/env node
import { createHash } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  ListResourcesRequestSchema,
  ReadResourceRequestSchema,
  ListPromptsRequestSchema,
  GetPromptRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { mkdir, writeFile, readdir, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";

const [command = "help", ...args] = process.argv.slice(2);
if (command === "help") {
  console.log(
    "IETF_MCP_URL=http://localhost:8787/mcp node scripts/client.ts <command>\nCommands: stdio | call <operation> '<JSON>' | search <corpus> <query> | gather '<JSON>' | stop <corpus> | status <corpus> | export <corpus> <directory> | install-skills <directory>\nCF_ACCESS_JWT (or CF_ACCESS_CLIENT_ID + CF_ACCESS_CLIENT_SECRET) supplies Cloudflare Access auth for /admin/*.",
  );
} else if (command === "install-skills") {
  const destination = resolve(args[0] ?? ".agents/skills");
  async function copy(source: string, target: string) {
    await mkdir(target, { recursive: true });
    for (const entry of await readdir(source, { withFileTypes: true })) {
      if (entry.isDirectory())
        await copy(join(source, entry.name), join(target, entry.name));
      else
        await writeFile(
          join(target, entry.name),
          await readFile(join(source, entry.name)),
          { flag: "wx" },
        );
    }
  }
  await copy(new URL("../skills", import.meta.url).pathname, destination);
  console.log(`Installed skills in ${destination}`);
} else {
  const base = new URL(process.env.IETF_MCP_URL ?? "http://localhost:8787/mcp");
  const headers: Record<string, string> = {};
  if (process.env.CF_ACCESS_JWT)
    headers["Cf-Access-Jwt-Assertion"] = process.env.CF_ACCESS_JWT;
  if (process.env.CF_ACCESS_CLIENT_ID && process.env.CF_ACCESS_CLIENT_SECRET) {
    headers["CF-Access-Client-Id"] = process.env.CF_ACCESS_CLIENT_ID;
    headers["CF-Access-Client-Secret"] = process.env.CF_ACCESS_CLIENT_SECRET;
  }
  const hasAccess = Boolean(
    process.env.CF_ACCESS_JWT ||
    (process.env.CF_ACCESS_CLIENT_ID && process.env.CF_ACCESS_CLIENT_SECRET),
  );
  const client = new Client({ name: "ietf-mcp-cli", version: "0.1.0" });
  const classic = new URL(base);
  classic.pathname = "/mcp/classic";
  await client.connect(
    new StreamableHTTPClientTransport(command === "stdio" ? base : classic, {
      requestInit: { headers },
    }),
  );
  async function call(name: string, input: Record<string, unknown>) {
    if (command === "export" && !hasAccess)
      await new Promise((resolve) => setTimeout(resolve, 600));
    const response = await client.callTool({ name, arguments: input });
    const content = response.content as { type: string; text?: string }[];
    const text = content
      .filter((x) => x.type === "text")
      .map((x) => x.text)
      .join("\n");
    let parsed: any;
    async function admin(path: string, body: unknown) {
      const target = new URL(base);
      target.pathname = path;
      const response = await fetch(target, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...headers },
        body: JSON.stringify(body),
      });
      const text = await response.text();
      if (!response.ok) throw new Error(`${response.status}: ${text}`);
      return JSON.parse(text);
    }
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = text;
    }
    if (response.isError || (parsed?.partial && parsed.reason))
      throw new Error(text);
    return parsed;
  }
  async function admin(path: string, body: unknown) {
    const target = new URL(base);
    target.pathname = path;
    const response = await fetch(target, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify(body),
    });
    const text = await response.text();
    if (!response.ok) throw new Error(`${response.status}: ${text}`);
    return JSON.parse(text);
  }
  try {
    if (command === "stdio") {
      const server = new Server(
        { name: "ietf-mcp-stdio", version: "0.1.0" },
        { capabilities: { tools: {}, resources: {}, prompts: {} } },
      );
      server.setRequestHandler(ListToolsRequestSchema, () =>
        client.listTools(),
      );
      server.setRequestHandler(CallToolRequestSchema, (r) =>
        client.callTool(r.params),
      );
      server.setRequestHandler(ListResourcesRequestSchema, () =>
        client.listResources(),
      );
      server.setRequestHandler(ReadResourceRequestSchema, (r) =>
        client.readResource(r.params),
      );
      server.setRequestHandler(ListPromptsRequestSchema, () =>
        client.listPrompts(),
      );
      server.setRequestHandler(GetPromptRequestSchema, (r) =>
        client.getPrompt(r.params),
      );
      await server.connect(new StdioServerTransport());
      await new Promise<void>((done) => process.stdin.once("end", done));
    } else if (command === "export") {
      if (!args[0] || !args[1])
        throw new Error("export requires corpus and directory");
      const destination = resolve(args[1]);
      await mkdir(destination, { recursive: true });
      let offset: number | null = 0;
      const manifest = [];
      let version: string | undefined;
      function sameSnapshot(actual: string) {
        version ??= actual;
        if (version !== actual)
          throw new Error(
            "Corpus refreshed during export; discard this incomplete directory and retry.",
          );
      }
      do {
        const page = await call("list_files", {
          corpus: args[0],
          limit: 50,
          offset,
        });
        sameSnapshot(page.version);
        for (const item of page.items) {
          let start = 1;
          const parts = [];
          while (true) {
            const chunk = await call("read_file_section", {
              corpus: args[0],
              id: item.id,
              start,
              lines: 100,
            });
            sameSnapshot(chunk.version);
            parts.push(chunk.text);
            if (chunk.end >= chunk.totalLines) break;
            start = chunk.end + 1;
          }
          const file =
            createHash("sha256").update(item.id).digest("hex") + ".md";
          await writeFile(
            join(destination, file),
            `# ${item.title}\n\nSource: ${item.url}\n\n${parts.join("\n")}`,
            { flag: "wx" },
          );
          manifest.push({ ...item, file, version: page.version });
        }
        offset = page.nextOffset;
      } while (offset !== null);
      await writeFile(
        join(destination, "manifest.json"),
        JSON.stringify(manifest, null, 2),
        { flag: "wx" },
      );
      console.log(`Exported ${manifest.length} records to ${destination}`);
    } else {
      const value =
        command === "call"
          ? await call(args[0], JSON.parse(args[1] ?? "{}"))
          : command === "search"
            ? await call("search_corpus", {
                corpus: args[0],
                query: args.slice(1).join(" "),
              })
            : command === "gather"
              ? hasAccess
                ? await admin("/admin/gather", JSON.parse(args[0]))
                : await call("start_gather", JSON.parse(args[0]))
              : command === "stop"
                ? await admin("/admin/stop", { corpus: args[0] })
                : command === "status"
                  ? await call("gather_status", { corpus: args[0] })
                  : (() => {
                      throw new Error(`Unknown command ${command}`);
                    })();
      console.log(JSON.stringify(value, null, 2));
    }
  } finally {
    await client.close();
  }
}
