import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    alias: [
      { find: /^@cloud-weave\/protocol\/demo$/, replacement: fileURLToPath(new URL("../../packages/protocol/src/demo.ts", import.meta.url)) },
      { find: /^@cloud-weave\/protocol$/, replacement: fileURLToPath(new URL("../../packages/protocol/src/index.ts", import.meta.url)) },
    ],
  },
  test: { include: ["tests/**/*.test.ts"] },
});
