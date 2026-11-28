import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    coverage: {
      provider: "v8",
      reporter: [["text", { skipFull: false }], "html", "json"],
      include: ["src/machines/**/*.ts", "src/iam/**/*.ts"],
      thresholds: { perFile: true, statements: 100, branches: 100, functions: 100, lines: 100 },
    },
  },
});
