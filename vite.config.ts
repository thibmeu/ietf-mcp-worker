import { defineConfig } from "vite";
import { cloudflare } from "@cloudflare/vite-plugin";

export default defineConfig({
  define: {
    __BUILD_TIME__: JSON.stringify(new Date().toUTCString()),
  },
  plugins: [
    cloudflare({
      auxiliaryWorkers: [
        { configPath: "./wrangler.eval.jsonc" },
        { configPath: "./wrangler.admin.jsonc" },
      ],
    }),
  ],
});
