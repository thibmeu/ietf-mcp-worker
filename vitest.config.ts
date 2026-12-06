import { defineConfig } from "vitest/config";
import { cloudflareTest } from "@cloudflare/vitest-plugin";
export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
      // Workers AI & Vectorize are remote-only; tests inject their own stubs.
      remoteBindings: false,
      miniflare: { bindings: { EMBEDDINGS: "off" } },
    }),
  ],
  test: {
    testTimeout: 30000,
    isolate: false,
    maxWorkers: 1,
    fileParallelism: false,
  },
});
