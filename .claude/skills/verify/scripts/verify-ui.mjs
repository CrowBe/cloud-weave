#!/usr/bin/env node
// Run the full `pnpm verify:ui` regression gate and keep its log and exit code as evidence.
// The Playwright suite starts its own control plane and mock fleet on 127.0.0.1:8787, so port 8787 must be free:
// launch the driving instance with --port 8788 (or clean it up) before calling this.
// Usage: node .claude/skills/verify/scripts/verify-ui.mjs --run-id <id>
import { spawn } from "node:child_process";
import { createWriteStream } from "node:fs";
import { join } from "node:path";
import { args, ensureEvidence, listeners, main, portIsFree, repoRoot, saveJson } from "./lib.mjs";

await main(async () => {
  const { runId } = args();
  if (!await portIsFree(8787)) {
    throw new Error(`Port 8787 is busy (pids ${listeners(8787).join(", ") || "unknown"}). pnpm verify:ui owns 8787; drive on --port 8788 or clean up first.`);
  }
  const directory = await ensureEvidence(runId);
  const logPath = join(directory, "verify-ui.log");
  const log = createWriteStream(logPath);
  const started = Date.now();
  const child = spawn("pnpm", ["verify:ui"], { cwd: repoRoot, env: { ...process.env, FORCE_COLOR: "0" }, stdio: ["ignore", "pipe", "pipe"] });
  for (const stream of [child.stdout, child.stderr]) {
    stream.on("data", (chunk) => { process.stdout.write(chunk); log.write(chunk); });
  }
  const exit = await new Promise((resolve) => child.once("close", (code, signal) => resolve(code ?? signal)));
  const footer = `\n[verify-ui] exit ${exit} after ${Math.round((Date.now() - started) / 1000)}s\n`;
  log.end(footer);
  process.stdout.write(footer);
  await saveJson(runId, "verify-ui.json", { runId, command: "pnpm verify:ui", exit, seconds: Math.round((Date.now() - started) / 1000), log: logPath,
    port8787FreeAfter: await portIsFree(8787) });
  if (exit !== 0) process.exitCode = 1;
});
