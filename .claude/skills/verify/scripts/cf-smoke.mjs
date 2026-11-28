#!/usr/bin/env node
// Cloudflare account smoke checks through the `cf` CLI only. Read-only against the account.
// Usage: node .claude/skills/verify/scripts/cf-smoke.mjs --run-id <id> [--deploy-dry-run]
//   --deploy-dry-run  also run `node scripts/cf/deploy.mjs --dry-run` (runs `cf build`, writes apps/control-plane/.cloudflare/output).
import { spawnSync } from "node:child_process";
import { statSync } from "node:fs";
import { join } from "node:path";
import { args, cfJson, controlPlaneDir, main, repoRoot, saveJson } from "./lib.mjs";

function run(command, commandArgs) {
  const started = Date.now();
  const result = spawnSync(command, commandArgs, { cwd: repoRoot, encoding: "utf8", env: { ...process.env, CF_TELEMETRY_DISABLED: "1" } });
  return { command: [command, ...commandArgs].join(" "), exit: result.status, ms: Date.now() - started, stdout: result.stdout.trim(), stderr: result.stderr.trim() };
}

await main(async () => {
  const { runId, values } = args({ "deploy-dry-run": { type: "boolean" } });
  const checks = [];

  const smoke = run("pnpm", ["--silent", "cf:smoke"]);
  const parsed = smoke.exit === 0 ? JSON.parse(smoke.stdout) : null;
  checks.push({ name: "pnpm cf:smoke", ok: parsed?.vectorize === "cloud-weave-tools" && parsed?.aiGateway === "cloud-weave-gateway", ...smoke, stdout: parsed ?? smoke.stdout });

  const identity = cfJson(["whoami"]);
  // Keep account identity out of the evidence: record only what proves auth works.
  checks.push({ name: "pnpm exec cf whoami", ok: identity.authenticated === true && identity.tokenValid !== false,
    summary: { authenticated: identity.authenticated, tokenValid: identity.tokenValid, accounts: identity.accounts?.length, expiresAt: identity.expiresAt } });

  const index = cfJson(["vectorize", "get", "cloud-weave-tools"]);
  const indexBody = index.result ?? index;
  checks.push({ name: "pnpm exec cf vectorize get cloud-weave-tools", ok: indexBody.name === "cloud-weave-tools",
    summary: { name: indexBody.name, config: indexBody.config } });

  const gateway = cfJson(["ai-gateway", "gateways", "get", "cloud-weave-gateway"]);
  const gatewayBody = gateway.result ?? gateway;
  checks.push({ name: "pnpm exec cf ai-gateway gateways get cloud-weave-gateway", ok: gatewayBody.id === "cloud-weave-gateway",
    summary: { id: gatewayBody.id, authentication: gatewayBody.authentication, rate_limiting_limit: gatewayBody.rate_limiting_limit } });

  if (values["deploy-dry-run"]) {
    const bundle = join(controlPlaneDir, ".cloudflare/output/v1/workers/default/bundle/index.js");
    const before = statSync(bundle, { throwIfNoEntry: false })?.mtimeMs ?? null;
    const dry = run("node", ["scripts/cf/deploy.mjs", "--dry-run"]);
    const after = statSync(bundle, { throwIfNoEntry: false })?.mtimeMs ?? null;
    checks.push({ name: "node scripts/cf/deploy.mjs --dry-run", ok: dry.exit === 0 && after !== null,
      observed: { bundleRebuilt: after !== before, bundle }, ...dry, stdout: undefined, stderr: undefined,
      outputTail: `${dry.stdout}\n${dry.stderr}`.trim().split("\n").slice(-15).join("\n") });
  }

  const ok = checks.every((entry) => entry.ok);
  const path = await saveJson(runId, "cf-smoke.json", { runId, ok, checkedAt: new Date().toISOString(), checks });
  for (const entry of checks) console.log(`${entry.ok ? "PASS" : "FAIL"}  ${entry.name}`);
  console.log(`cf smoke evidence: ${path}`);
  if (!ok) process.exitCode = 1;
});
