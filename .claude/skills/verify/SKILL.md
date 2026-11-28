---
name: verify
description: "Launch, drive, and prove Cloud Weave end to end: the React control-plane web UI (Fleet, Providers, Console, Traces at http://127.0.0.1:8787), the harness-node CLI (login, up, grant, revoke --all, mock-fleet), and the Cloudflare surfaces behind them (WorkspaceDO, DeviceNodeDO Hibernatable WebSocket with Ed25519 challenge-response, SessionDO Agent WebSocket streaming, Vectorize cloud-weave-tools, AI Gateway cloud-weave-gateway) through the cf CLI only. Use it whenever you change apps/control-plane, apps/harness-node, packages/protocol, or scripts/cf and must show the change works in the real app, before claiming a UI/CLI/Durable Object fix is done, to run the pnpm verify:ui regression gate, or when asked to run, screenshot, or smoke-test Cloud Weave."
---

# Verify Cloud Weave

Cloud Weave is a pnpm monorepo. A user touches three surfaces:

- **Web UI** (primary): `apps/control-plane`, a React app served by a Cloudflare Worker under `cf dev` (Vite + workerd). Routes `/fleet`, `/providers`, `/console`, `/traces`.
- **CLI**: `apps/harness-node/dist/cli.js` (`harness` bin). Enrolls a device node over the `/ws/node/:id` WebSocket and executes leased tools.
- **Cloudflare**: three SQLite Durable Objects (`WorkspaceDO`, `DeviceNodeDO`, `SessionDO`), plus Vectorize `cloud-weave-tools` and AI Gateway `cloud-weave-gateway` in the account. Use `pnpm exec cf` (`cf@1.0.0-rc.6`) for every Cloudflare command. Do not install or run any other Cloudflare CLI, and do not add a TOML, JSON, or JSONC Worker config file. `apps/control-plane/cloudflare.config.ts` is the only Worker config.

All helpers live in `.claude/skills/verify/scripts/` and take the same `--run-id <id>`. Pick a fresh id for each proof (for example `proof-$(date -u +%Y%m%dT%H%M%SZ)`). Run every command from the repo root.

The feature map in [`features/README.md`](features/README.md) is the maintained list of what to drive. If a proof drives only one entry point, it is incomplete when the map lists more.

## Launch

```bash
RUN=proof-$(date -u +%Y%m%dT%H%M%SZ)
node .claude/skills/verify/scripts/launch.mjs --run-id "$RUN" --port 8788   # side-by-side with pnpm verify:ui
node .claude/skills/verify/scripts/launch.mjs --run-id "$RUN"               # default port 8787 = the repo's dev:e2e script
```

`launch.mjs` does the following:

1. Refuses to start if `run.json` already exists for the id or if the port is busy. Never drive an instance this run did not start.
2. Runs `pnpm build` if `apps/harness-node/dist/cli.js` is missing.
3. Creates the disposable state dir `$TMPDIR/cloud-weave-verify-<run-id>/` (`workerd/`, `fleet/`, `logs/`, `run.json`) and the evidence dir `.verify-evidence/verify-skill-proof/<run-id>/`.
4. Starts the control plane in its own process group with `CLOUD_WEAVE_TEST_STATE_DIR=<state>/workerd`, `CLOUD_WEAVE_MOCK_INFERENCE=1`, `CLOUD_WEAVE_ENABLE_TEST_SEED=1`, and `APP_ORIGIN=http://127.0.0.1:<port>`:
   - Port 8787: `pnpm --filter @cloud-weave/control-plane dev:e2e` (hard-codes `--port 8787 --strictPort`).
   - Any other port: `pnpm exec cf dev -- --port <port> --strictPort` in `apps/control-plane` with the same env.
5. Waits up to 120 s for `GET /api/health` to return `{"status":"ok"}`.
6. Seeds the workspace: `POST /api/seed {"nowMs":1795773600000}`. That value is `2026-11-27T10:00:00Z`, the same epoch the Playwright suite freezes `page.clock` at. The response matches `BootstrapPayloadSchema` (`capabilities.testSeed: true` and `serverTimeMs`). The seed route exists only on loopback with `CLOUD_WEAVE_ENABLE_TEST_SEED=1`.
7. Starts `node apps/harness-node/dist/cli.js mock-fleet --control-plane <base> --config-dir <state>/fleet` in its own process group.
8. **Ready** means both `arch-hypr-gpu01` and `macbook-m4-max` show `status: "online"` with a 43-char Ed25519 `publicKey` and `hardware` in `GET /api/fleet/nodes`. A health 200 alone is not ready.
9. Records every process group it spawned in `run.json`. pnpm 12 and `cf dev` move Vite and workerd into their own groups, so launch walks the PID tree under each root and records each descendant PGID.

Launch prints a JSON block with `"ready": true`. A cold first start can take about 60 s. Warm starts take about 5 s. If launch fails, it kills only its own groups, copies logs to `<evidence>/launch-failure-*.log`, and removes the state dir.

**Isolation rules**

- Each run id gets its own workerd persistence dir, mock-fleet keys, and port. Two runs can share a machine only if their ports differ.
- `pnpm verify:ui` and `apps/control-plane/tests/live-smoke.ts` both start their own stack on **8787** and refuse a busy port. To drive and run the gate in one proof, launch on `--port 8788`.
- Do not point the Playwright suite (`apps/control-plane/playwright.config.ts`, `baseURL` 8787) at a run launched by this skill. Its global setup owns its own stack.

## Doctor

Doctor is a read-only check that tells you whether the instance is worth driving. Run it right after launch, and again whenever something looks off:

```bash
node .claude/skills/verify/scripts/doctor.mjs --run-id "$RUN" --save        # --save writes doctor.json to evidence
node .claude/skills/verify/scripts/doctor.mjs --run-id "$RUN" --skip-cf     # offline: skip Cloudflare account checks
```

It prints one PASS or FAIL line per check and exits 1 if any check fails:

- `run.json` exists and every tracked process group is alive.
- **Port ownership**: every PID listening on the port (`ss -ltnpH`) belongs to a PGID this run recorded.
- `GET /api/health` returns `{"status":"ok"}`.
- `arch-hypr-gpu01` and `macbook-m4-max` are `online` with an Ed25519 key and hardware.
- `pnpm exec cf whoami` reports `authenticated` and a valid token. It also prints `tokenMinutesLeft`. The OAuth token is short-lived, so re-run `pnpm exec cf login` if it is near 0.
- `pnpm cf:smoke` passes, which proves Vectorize `cloud-weave-tools` and AI Gateway `cloud-weave-gateway` exist.

Do not drive an instance whose doctor fails.

## Drive

Each recipe pairs a user action with the state it should produce. Per-feature steps, preconditions, and gotchas are in `features/*.md`.

### Browser journeys (Playwright, real clicks and typing)

```bash
node .claude/skills/verify/scripts/drive-feature.mjs --run-id "$RUN" --feature fleet-and-leases            # --viewport desktop|mobile|both (default both)
node .claude/skills/verify/scripts/drive-feature.mjs --run-id "$RUN" --feature provider-auth-and-routing
node .claude/skills/verify/scripts/drive-feature.mjs --run-id "$RUN" --feature agent-console-and-tools
node .claude/skills/verify/scripts/drive-feature.mjs --run-id "$RUN" --feature trace-explorer-and-audit
```

The driver loads `@playwright/test` from `apps/control-plane` and runs Chromium at `1440x900` (desktop) and `390x844` (mobile, touch). It uses dark mode and reduced motion, and installs `page.clock` at `2026-11-27T10:00:00Z`, the same as the suite.

The driver uses only stable handles:

- `data-testid`: `nav-<route>`, `view-<route>`, `node-card-<id>`, `open-grant-dialog`, `grant-dialog`, `lease-revoke-all`, `console-send`, `guardrail-approve`, `span-table`, and others.
- ARIA roles and names: `getByRole("button", { name: "Approve" })`, `Revoke`, and `Deny`.

Each step records the action and what the UI showed afterwards. The driver fails the journey on any console error, page error, or HTTP 5xx. It then checks a side effect through a second view, either the API or the node's filesystem.

For ad-hoc driving outside the helper, use the same pattern in a scratch script:

```js
// node scratch.mjs  (resolve Playwright from the control-plane package)
import { createRequire } from "node:module";
const { chromium, expect } = createRequire(process.cwd() + "/apps/control-plane/package.json")("@playwright/test");
const browser = await chromium.launch();
const page = await browser.newPage({ baseURL: "http://127.0.0.1:8788", viewport: { width: 1440, height: 900 } });
await page.clock.install({ time: new Date("2026-11-27T10:00:00Z") });
await page.goto("/fleet");
await expect(page.getByTestId("node-count")).toHaveText("2/2");
await page.getByTestId("open-grant-dialog").click();
console.log(await page.locator("body").ariaSnapshot());
await browser.close();
```

### WebSocket and Durable Object live assertions

```bash
node .claude/skills/verify/scripts/live-check.mjs --run-id "$RUN" --suite do-ws        # writes do-ws-transcript.log
```

This suite checks each Durable Object against the running instance:

- **WorkspaceDO**: SQLite device records, IAM, and audit. Viewer `POST /api/seed` returns `403`.
- **DeviceNodeDO**: Hibernatable WebSocket `ws://<base>/ws/node/arch-hypr-gpu01`. The suite sends `hello` and receives `auth_challenge`, then sends an `auth_response` signed with the wrong Ed25519 key. The server must close the socket with `1008` while the real node stays `online`.
- **SessionDO**: the suite opens the Agent WebSocket `/agents/session-do/<sessionId>` (it waits for `session_snapshot`) and posts `POST /api/sessions/:id/turns` with `"Write the Cloud Weave demo file using fs.write."`. The turn must:
  1. Return `status: "paused"`, with exactly 3 `lint_repair` events from the PayloadLinter (`$tool`, `$arguments`, `$arguments.pth`) and `guardrail_approval_required` at `high` risk from the GuardrailScorer.
  2. Return `403` when a viewer tries to approve.
  3. Mint a lease with `201` when the owner approves, then auto-resume. The WebSocket streams `guardrail_approval_resolved`, `tool_invoke`, `tool_result(ok)`, and `done`.
  4. Leave the side effect `<state>/fleet/arch-hypr-gpu01/files/cloud-weave-demo.txt` containing `Cloud Weave verified`.
- **Lease JWT**: `POST /api/fleet/nodes/arch-hypr-gpu01/tools/invoke` with the minted `leaseJwt` returns the file content. After `POST /api/fleet/leases/:id/revoke`, the same JWT returns `403 "A valid device lease is required"`.
- **Traces**: `GET /api/traces?traceId=<runId>` contains `device.invoke` with status ok, and `/api/traces/repairs` has 3 rows.

For a standalone, self-launching variant, run `node apps/control-plane/tests/live-smoke.ts` (Node 26 strips the types). It owns port 8787, so run it only when 8787 is free. It also checks device inference NDJSON deltas. This skill's own proof does not run it.

### harness-node CLI

```bash
node .claude/skills/verify/scripts/live-check.mjs --run-id "$RUN" --suite harness-cli  # writes harness-cli-transcript.log
```

This suite runs the CLI against the instance:

1. `harness --help`
2. `harness login --node-id verify-cli-<run>-<ts>`: registers a fresh Ed25519 key.
3. `harness up --mock`: the node goes `online` after challenge-response. It runs in its own tracked process group.
4. The owner grants `device:exec` with `PUT /api/fleet/nodes/:id/grants`.
5. `harness grant --scope device:exec --ttl 120`: the request is `pending` in `/api/fleet/lease-requests`.
6. The owner approves the request, and a leased `fs.write` creates `<state>/<node>/files/cli-proof.txt`.
7. `harness revoke --all`: the lease is `revoked`, and reusing the JWT returns `403`.
8. `harness revoke` without `--all` exits `1`.

Run `--suite all` (the default) to run both suites.

### cf CLI smoke checks

```bash
node .claude/skills/verify/scripts/cf-smoke.mjs --run-id "$RUN" [--deploy-dry-run]   # writes cf-smoke.json
```

This runs:

- `pnpm cf:smoke`
- `pnpm exec cf whoami` (the evidence keeps only the auth booleans, account count, and expiry, never the account email)
- `pnpm exec cf vectorize get cloud-weave-tools`
- `pnpm exec cf ai-gateway gateways get cloud-weave-gateway`

With `--deploy-dry-run`, it also runs `node scripts/cf/deploy.mjs --dry-run`. That command runs `cf build`, which rewrites `apps/control-plane/.cloudflare/output/` (gitignored), and then `cf deploy --prebuilt --dry-run`, which prints the bindings and exits without uploading. The helper confirms the rebuild by checking the bundle's mtime. Never run `pnpm cf:deploy` without `--dry-run` during verification. `pnpm cf:smoke --url <https-url>` additionally checks a deployed `/api/health`.

### Full regression gate

```bash
node .claude/skills/verify/scripts/verify-ui.mjs --run-id "$RUN"   # needs port 8787 free; writes verify-ui.log + verify-ui.json
```

This runs `pnpm verify:ui`, which is the following chain:

1. `pnpm typecheck`: `tsc` in every package plus `scripts/check-no-any.mjs`, which bans explicit `any` in `packages/*/{src,tests}` and `apps/*/{src,tests,e2e}`.
2. `pnpm test:coverage`: protocol IAM, state machines, and the reducer at 100% coverage.
3. `pnpm test:fuzz`: `fast-check` fuzzing.
4. `pnpm test:e2e`: Playwright across the `desktop` (1440x900) and `mobile` (390x844) projects. The clock is frozen, and the suite asserts CLS < 0.01, click-to-next-paint <= 200 ms, no horizontal overflow, and zero console errors, page errors, or 5xx responses.

The Playwright global setup launches its own control plane and mock fleet on 8787 and frees the port afterwards. A full run takes several minutes.

## Evidence

All proof goes to `.verify-evidence/verify-skill-proof/<run-id>/`. Git ignores `.verify-evidence/`, and cleanup never deletes it.

| Artifact | Producer |
| --- | --- |
| `doctor.json` | `doctor.mjs --save` |
| `<feature>/<viewport>/before.png`, `after.png` (+ `paused.png`, `span-dialog.png`) | `drive-feature.mjs` |
| `<feature>/<viewport>/aria.yml` (ARIA snapshot of `body` at the end state) | `drive-feature.mjs` |
| `<feature>/<viewport>/steps.json` (each action, observed state, side effects, browser problems) | `drive-feature.mjs` |
| `<feature>/summary.json` | `drive-feature.mjs` |
| `do-ws-transcript.log`, `harness-cli-transcript.log` | `live-check.mjs` |
| `cf-smoke.json` | `cf-smoke.mjs` |
| `verify-ui.log` (ends with `[verify-ui] exit <code>`), `verify-ui.json` | `verify-ui.mjs` |
| `control-plane.log`, `mock-fleet.log`, `run.json`, `cleanup.json` | `cleanup.mjs` (copied before state removal) |

Proof standards:

- **Drive the real user path.** Use real clicks, `selectOption`, and `pressSequentially` on the UI, and real CLI invocations. `POST /api/seed` is the only test-only route, and it is used only to reach the baseline state.
- **Capture the action and the result.** Every `steps.json` entry pairs the action with what the UI showed afterwards. Screenshots come in before/after pairs.
- **Check side effects through a second view.**
  - Console approval writes `cloud-weave-demo.txt` with `Cloud Weave verified` on the node's filesystem.
  - A revoked lease reads back as `revoked` from `/api/fleet/leases`, and its JWT then gets `403`.
  - A saved routing policy reads back from `/api/providers/routing-policy` after a reload.
  - The CLI node writes `cli-proof.txt`.
- **Mocks** sit only at existing production boundaries: mock inference (`CLOUD_WEAVE_MOCK_INFERENCE=1`), the loopback OAuth authorize endpoint, and `--mock` harness hardware and plugins. The Workers, Durable Objects, WebSockets, Ed25519, JWT, and filesystem work are all real.
- **Report skips plainly.** If a journey cannot run, report the command and the unmet precondition. Do not count a different entry point as verified in its place.

## Cleanup

```bash
node .claude/skills/verify/scripts/cleanup.mjs --run-id "$RUN"
```

Cleanup is idempotent, so you can rerun it after a failed attempt. It does the following:

1. Reads `run.json`.
2. For each tracked process, newest first (harness-up, then mock-fleet, then control-plane), sends `SIGTERM` to every recorded PGID, plus any group that still descends from the recorded root PID.
3. Waits 8 s, sends `SIGKILL` to any group that is still alive, then waits for the port to be released.
4. Copies the logs and `run.json` into the evidence dir, removes `$TMPDIR/cloud-weave-verify-<run-id>/`, and writes `cleanup.json` (`portFree`, `portListeners`, and the per-process result).

Never use `pkill`, `killall`, or kill by process name. Other Vite, workerd, or node processes on this machine are not yours. If `run.json` is gone, cleanup reports that it has nothing to stop. In that case, find stray listeners with `ss -ltnp 'sport = :8788'` and decide by PID lineage, not by name.

After cleanup, confirm the following:

```bash
ss -ltnH 'sport = :8787'; ss -ltnH 'sport = :8788'      # both empty
ls .verify-evidence/verify-skill-proof/"$RUN"            # artifacts still present
```

## Helpers

| Script | Invocation | Notes |
| --- | --- | --- |
| `scripts/launch.mjs` | `node .claude/skills/verify/scripts/launch.mjs --run-id <id> [--port 8787] [--seed-now <ms>]` | Isolated stack. Ready when both mock nodes are online. |
| `scripts/doctor.mjs` | `node .claude/skills/verify/scripts/doctor.mjs --run-id <id> [--skip-cf] [--save]` | Read-only. Exits 1 on any FAIL. |
| `scripts/drive-feature.mjs` | `node .claude/skills/verify/scripts/drive-feature.mjs --run-id <id> --feature <fleet-and-leases\|provider-auth-and-routing\|agent-console-and-tools\|trace-explorer-and-audit> [--viewport desktop\|mobile\|both] [--headed]` | Playwright user journey with screenshots, ARIA snapshot, steps, and side effects. |
| `scripts/live-check.mjs` | `node .claude/skills/verify/scripts/live-check.mjs --run-id <id> [--suite do-ws\|harness-cli\|all]` | Durable Object and WebSocket assertions plus the harness CLI journey. |
| `scripts/cf-smoke.mjs` | `node .claude/skills/verify/scripts/cf-smoke.mjs --run-id <id> [--deploy-dry-run]` | `cf` CLI only. Read-only against the account. |
| `scripts/verify-ui.mjs` | `node .claude/skills/verify/scripts/verify-ui.mjs --run-id <id>` | `pnpm verify:ui` with its log and exit code. Needs 8787 free. |
| `scripts/cleanup.mjs` | `node .claude/skills/verify/scripts/cleanup.mjs --run-id <id>` | PID-tracked teardown. Keeps evidence. |
| `scripts/lib.mjs` | imported only | Shared paths, process-group tracking, the `cf` JSON runner, and Playwright and protocol loaders. |

Full proof sequence:

```bash
RUN=proof-$(date -u +%Y%m%dT%H%M%SZ); S=.claude/skills/verify/scripts
node $S/launch.mjs --run-id $RUN --port 8788 && node $S/doctor.mjs --run-id $RUN --save &&
node $S/drive-feature.mjs --run-id $RUN --feature agent-console-and-tools &&
node $S/live-check.mjs --run-id $RUN && node $S/cf-smoke.mjs --run-id $RUN --deploy-dry-run &&
node $S/verify-ui.mjs --run-id $RUN
node $S/cleanup.mjs --run-id $RUN   # always, even after a failure
```
