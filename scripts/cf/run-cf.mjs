import { spawnSync } from "node:child_process";
import { stripVTControlCharacters } from "node:util";
import { fileURLToPath } from "node:url";

export const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
export const controlPlane = fileURLToPath(new URL("../../apps/control-plane/", import.meta.url));
export const workerName = "cloud-weave-control-plane";
export const vectorIndex = "cloud-weave-tools";
export const gatewayId = "cloud-weave-gateway";

export function runCf(args, { cwd = repoRoot, json = false, sensitive = false } = {}) {
  const result = spawnSync("pnpm", ["exec", "cf", ...args], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, CF_QUIET: "1", CF_TELEMETRY_DISABLED: "1" },
    stdio: sensitive || json ? ["ignore", "pipe", "pipe"] : "inherit",
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    const command = sensitive ? args.slice(0, 3) : args;
    const details = sensitive ? "" : (result.stderr || result.stdout || "").trim();
    throw new Error(`cf ${command.join(" ")} failed (${result.signal ?? result.status})${details ? `\n${details}` : ""}`);
  }
  if (!json) return;
  const output = stripVTControlCharacters(result.stdout)
    .split(/[\r\n]+/)
    .filter((line) => !/^\s*(?:🍊(?:☁️?)?\s*cf\b|[⠁-⣿]|[─│┌└├╭╰◇◆⎔])/u.test(line))
    .join("\n").trim();
  try {
    return JSON.parse(output);
  } catch (error) {
    throw new Error(`cf ${args.join(" ")} did not return valid JSON`, { cause: error });
  }
}

export async function main(run) {
  try {
    await run();
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
