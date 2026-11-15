import { defineConfig } from "vitest/config";
import { cloudflareTest } from "@cloudflare/vitest-plugin";
export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
      // Workers AI is remote-only; tests inject their own AI stub.
      remoteBindings: false,
      miniflare: { bindings: { ADMIN_TOKEN: "test-operator-token" } },
    }),
  ],
  test: {
    testTimeout: 30000,
    isolate: false,
    maxWorkers: 1,
    fileParallelism: false,
  },
});
