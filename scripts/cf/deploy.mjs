import { controlPlane, main, runCf } from "./run-cf.mjs";

await main(() => {
  const args = process.argv.slice(2);
  const dryRun = args.includes("--dry-run");
  if (args.length > Number(dryRun)) throw new Error("Usage: pnpm cf:deploy [--dry-run]");

  const options = { cwd: controlPlane };
  runCf(["build"], options);
  runCf(["deploy", "--prebuilt", ...(dryRun ? ["--dry-run"] : [])], options);
});
