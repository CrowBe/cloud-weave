import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { controlPlane, main, runCf, workerName } from "./run-cf.mjs";

const keys = [
  "VAULT_MASTER_KEY", "CODEX_OAUTH_CLIENT_ID", "CODEX_OAUTH_CLIENT_SECRET",
  "GOOGLE_OAUTH_CLIENT_ID", "GOOGLE_OAUTH_CLIENT_SECRET", "CF_ACCESS_CLIENT_ID", "CF_ACCESS_CLIENT_SECRET",
];

await main(async () => {
  const args = process.argv.slice(2);
  const dryRun = args.includes("--dry-run");
  if (args.length > Number(dryRun)) throw new Error("Usage: pnpm cf:secrets [--dry-run]");
  const names = keys.filter((name) => process.env[name]);
  if (names.length && !dryRun) {
    const directory = await mkdtemp(join(tmpdir(), "cloud-weave-secrets-"));
    try {
      const file = join(directory, "secrets.json");
      const secrets = Object.fromEntries(names.map((name) => [name, { type: "secret_text", text: process.env[name] }]));
      await writeFile(file, JSON.stringify(secrets), { mode: 0o600, flag: "wx" });
      runCf(["workers", "secrets", "bulk-edit", "--worker", workerName, "--secrets", `@${file}`], {
        cwd: controlPlane, sensitive: true,
      });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }
  console.log(JSON.stringify({ worker: workerName, dryRun, secrets: names }, null, 2));
});
