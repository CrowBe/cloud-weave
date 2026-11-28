// Shared helpers for the Cloud Weave verify skill scripts. Not executable on its own.
import { spawn, spawnSync } from "node:child_process";
import { closeSync, openSync, readdirSync, readFileSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import { fileURLToPath, pathToFileURL } from "node:url";

export const repoRoot = fileURLToPath(new URL("../../../../", import.meta.url));
export const controlPlaneDir = join(repoRoot, "apps/control-plane");
export const harnessCli = join(repoRoot, "apps/harness-node/dist/cli.js");
export const fleetNodeIds = ["arch-hypr-gpu01", "macbook-m4-max"];
/** Same epoch the Playwright suite seeds and freezes `page.clock` at (apps/control-plane/e2e/constants.ts). */
export const E2E_EPOCH = "2026-11-27T10:00:00Z";
export const E2E_EPOCH_MS = Date.parse(E2E_EPOCH);

export function args(spec = {}) {
  const { values } = parseArgs({ options: { "run-id": { type: "string" }, ...spec }, strict: true });
  const runId = values["run-id"];
  if (!runId || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(runId)) {
    throw new Error("Pass --run-id <id> (letters, digits, . _ -). Reuse the same id for launch, doctor, drive, and cleanup.");
  }
  return { runId, values };
}

/** Disposable state for one run: workerd persistence, mock-fleet config, logs, and run.json. Removed by cleanup. */
export const stateDir = (runId) => join(tmpdir(), `cloud-weave-verify-${runId}`);
/** Proof artifacts for one run. Cleanup never touches this directory. */
export const evidenceDir = (runId) => join(repoRoot, ".verify-evidence/verify-skill-proof", runId);
export const runFile = (runId) => join(stateDir(runId), "run.json");

export async function readRun(runId) {
  try {
    return JSON.parse(await readFile(runFile(runId), "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

export async function writeRun(run) {
  await writeFile(runFile(run.runId), JSON.stringify(run, null, 2) + "\n");
}

export async function ensureEvidence(runId) {
  const directory = evidenceDir(runId);
  await mkdir(directory, { recursive: true });
  return directory;
}

export async function saveJson(runId, name, value) {
  const path = join(await ensureEvidence(runId), name);
  await writeFile(path, JSON.stringify(value, null, 2) + "\n");
  return path;
}

export async function portIsFree(port) {
  const server = createServer();
  return new Promise((resolve) => {
    server.once("error", () => resolve(false));
    server.listen(port, "127.0.0.1", () => server.close(() => resolve(true)));
  });
}

export async function waitFor(label, check, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  while (Date.now() < deadline) {
    try {
      const value = await check();
      if (value !== undefined) return value;
    } catch (error) {
      lastError = error;
    }
    await delay(200);
  }
  throw new Error(`Timed out waiting for ${label}${lastError ? `: ${lastError.message}` : ""}`);
}

/**
 * Starts a child as the leader of its own process group, writing straight to a log file so the child
 * outlives this script without a pipe that would break when it exits.
 */
export function startGroup(command, commandArgs, { cwd, env, logPath }) {
  const fd = openSync(logPath, "a");
  const child = spawn(command, commandArgs, { cwd, env, detached: true, stdio: ["ignore", fd, fd] });
  closeSync(fd);
  child.unref();
  return child;
}

function procStat(pid) {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    return { ppid: Number(fields[1]), pgid: Number(fields[2]) };
  } catch {
    return undefined;
  }
}

/** Process group id of a PID, read from /proc/<pid>/stat. */
export const pgidOf = (pid) => procStat(pid)?.pgid;

/**
 * Every process group under a root PID. pnpm 12 and `cf dev` move children (Vite, workerd) into their own
 * groups, so signalling only the root group would strand them. Tracked by PID lineage, never by name.
 */
export function descendantGroups(rootPid) {
  const children = new Map();
  for (const entry of readdirSync("/proc")) {
    if (!/^\d+$/.test(entry)) continue;
    const stat = procStat(Number(entry));
    if (!stat) continue;
    children.set(stat.ppid, [...(children.get(stat.ppid) ?? []), Number(entry)]);
  }
  const groups = new Set();
  const queue = [rootPid];
  while (queue.length) {
    const pid = queue.shift();
    const pgid = pgidOf(pid);
    if (pgid) groups.add(pgid);
    queue.push(...(children.get(pid) ?? []));
  }
  return [...groups];
}

export function groupAlive(pgid) {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (error) {
    if (error.code === "ESRCH") return false;
    if (error.code === "EPERM") return true;
    throw error;
  }
}

export function signalGroup(pgid, signal) {
  try {
    process.kill(-pgid, signal);
    return true;
  } catch (error) {
    if (error.code === "ESRCH") return false;
    throw error;
  }
}

/** PIDs listening on a TCP port, from `ss -ltnpH`. Empty when nothing listens or `ss` hides other users' sockets. */
export function listeners(port) {
  const result = spawnSync("ss", ["-ltnpH", `sport = :${port}`], { encoding: "utf8" });
  if (result.status !== 0) return [];
  return [...result.stdout.matchAll(/pid=(\d+)/g)].map((match) => Number(match[1]));
}

/** Runs `pnpm exec cf ...` from the repo root and returns stdout parsed as JSON. The cf CLI is the only Cloudflare CLI. */
export function cfJson(cfArgs) {
  const result = spawnSync("pnpm", ["exec", "cf", ...cfArgs], {
    cwd: repoRoot, encoding: "utf8", env: { ...process.env, CF_QUIET: "1", CF_TELEMETRY_DISABLED: "1" },
  });
  if (result.status !== 0) throw new Error(`cf ${cfArgs.join(" ")} exited ${result.status}: ${(result.stderr || result.stdout).trim()}`);
  const start = result.stdout.indexOf("{");
  return JSON.parse(result.stdout.slice(start));
}

/** Loads a package installed for the control plane (for example `@playwright/test`) without a root dependency. */
export async function importFromControlPlane(specifier) {
  const require = createRequire(join(controlPlaneDir, "package.json"));
  return import(pathToFileURL(require.resolve(specifier)).href);
}

export async function importProtocol() {
  return import(pathToFileURL(join(repoRoot, "packages/protocol/dist/index.js")).href);
}

export async function api(base, path, { body, method, headers } = {}) {
  const response = await fetch(new URL(path, base), {
    method: method ?? (body === undefined ? "GET" : "POST"),
    headers: { "Content-Type": "application/json", ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(20_000),
  });
  const text = await response.text();
  let json;
  try { json = text ? JSON.parse(text) : null; } catch { json = text; }
  return { status: response.status, json };
}

export async function main(run) {
  try {
    await run();
  } catch (error) {
    console.error(`FAIL: ${error.message}`);
    process.exitCode = 1;
  }
}
