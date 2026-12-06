import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { defineConfig } from "vitest/config";
import { cloudflareTest } from "@cloudflare/vitest-plugin";

const evalDir = resolve("dist/ietf_mcp_eval");
const evalModules = [
  {
    type: "ESModule" as const,
    path: resolve(evalDir, "index.js"),
    contents: readFileSync(resolve(evalDir, "index.js")),
  },
  ...readdirSync(resolve(evalDir, "assets")).map((file) => ({
    type: (file.endsWith(".wasm") ? "CompiledWasm" : "ESModule") as "CompiledWasm" | "ESModule",
    path: resolve(evalDir, "assets", file),
    contents: readFileSync(resolve(evalDir, "assets", file)),
  })),
];

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
      // Workers AI & Vectorize are remote-only; tests inject their own stubs.
      remoteBindings: false,
      miniflare: {
        bindings: { EMBEDDINGS: "off" },
        workers: [
          {
            name: "ietf-mcp-eval",
            compatibilityDate: "2026-11-14",
            modulesRoot: evalDir,
            modules: evalModules,
          },
        ],
      },
    }),
  ],
  test: {
    testTimeout: 30000,
    isolate: false,
    maxWorkers: 1,
    fileParallelism: false,
  },
});
