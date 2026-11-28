# harness-node CLI

`harness` (`apps/harness-node/dist/cli.js`) is what a device owner runs on a GPU box or a laptop:

- `login` enrolls the node with a new Ed25519 key.
- `up` keeps a Hibernatable WebSocket to its `DeviceNodeDO`, answers the Ed25519 challenge, streams telemetry, and executes leased tools in a sandboxed `files/` root.
- `grant` requests a JIT lease, and `revoke --all` revokes the node's leases.
- `mock-fleet` runs the two demo nodes.

The control plane rejects a revoked lease JWT with `403`. The `cf` smoke checks for the Cloudflare account behind it belong here too.

## Sub-features

- `cli-help`: `harness --help` lists `login, up, grant, revoke --all, mock-fleet` and exits `0`.
- `cli-login`: `harness login --node-id <id> --name <name> --config-dir <dir>` writes `node.json` and prints `Registered <id> with <origin>`.
- `cli-up`: `harness up --config-dir <dir> [--mock]` brings the node `online` through `hello`, `auth_challenge`, `auth_response`, and `auth_ok`.
- `cli-grant`: `harness grant --scope <scope> --ttl <s> --reason <text>` prints the new request JSON, and the request is `pending`.
- `cli-revoke-all`: `harness revoke --all` prints the revoked leases. Without `--all` it exits `1`.
- `cli-mock-fleet`: `harness mock-fleet --control-plane <url> --config-dir <dir>` brings `arch-hypr-gpu01` and `macbook-m4-max` online.
- `cli-lease-enforcement`: a leased tool call succeeds, and the same JWT gets `403` after revocation.
- `cli-forged-handshake`: an `auth_response` signed with the wrong key is closed with `1008`.
- `cli-cf-smoke`: `pnpm cf:smoke`, `cf whoami`, `cf vectorize get cloud-weave-tools`, `cf ai-gateway gateways get cloud-weave-gateway`, and `node scripts/cf/deploy.mjs --dry-run`.

## How to get to it (user POV)

- In a terminal, run `node apps/harness-node/dist/cli.js <command> --control-plane http://127.0.0.1:<port> --config-dir <dir>`. The `harness` bin is the same file. The default config dir is `~/.config/cloud-weave`, so always pass a disposable `--config-dir` when verifying.
- The node then appears on `/fleet`, and its lease requests appear in the Fleet lease queue.
- For Cloudflare, run `pnpm cf:smoke` and `pnpm exec cf ...` from the repo root.

## Driving it with live-check.mjs

Preconditions:

- Baseline state. `mock-fleet` is already running from `launch.mjs`, which covers `cli-mock-fleet`.
- `apps/harness-node/dist/cli.js` exists (`launch.mjs` runs `pnpm build` if it is missing).
- For the `cf` checks: `pnpm exec cf whoami` is authenticated.

- **Mock fleet.** Run `node .claude/skills/verify/scripts/doctor.mjs --run-id "$RUN"`. Both `node … online with Ed25519 key` lines are PASS.
- **Help.** Run `node .claude/skills/verify/scripts/live-check.mjs --run-id "$RUN" --suite harness-cli`. Its first entry is `harness --help` with exit `0` and the command list.
- **Login.** The suite runs `harness login --node-id verify-cli-<run>-<ts> --name "Verify CLI node" --config-dir <state>/<node>`. It exits `0` and prints `Registered verify-cli-…`.
- **Up.** The suite runs `harness up --mock` in a tracked process group. `GET /api/fleet/nodes` shows the node `online` with a 43-char key.
- **Grant scope.** The owner grants `device:exec` with `PUT /api/fleet/nodes/<node>/grants {"scopes":["device:exec"]}`. The response grants are `["device:exec"]`.
- **Request lease.** The suite runs `harness grant --scope device:exec --ttl 120 --reason "verify cli grant"`. It exits `0`, the JSON has `deviceId=<node>`, and `/api/fleet/lease-requests` shows the request `pending`.
- **Leased execution.** The owner approves (`201`). `POST /api/fleet/nodes/<node>/tools/invoke` with `fs.write cli-proof.txt` returns `ok`, and `<state>/<node>/files/cli-proof.txt` reads `harness verified`.
- **Revoke all.** The suite runs `harness revoke --all`. It exits `0`, and the lease is `revoked`. Reusing the JWT returns `403 "A valid device lease is required"`. `harness revoke` without `--all` exits `1`.
- **Forged handshake.** `--suite do-ws` connects to `/ws/node/arch-hypr-gpu01`, receives `auth_challenge`, and signs the challenge with the wrong key. The socket closes `1008`, and the real node stays `online`.
- **cf smoke.** Run `node .claude/skills/verify/scripts/cf-smoke.mjs --run-id "$RUN" --deploy-dry-run`. All five lines are PASS, and `cf-smoke.json` holds the summaries. The dry-run records `bundleRebuilt: true` and ends with `--dry-run: exiting now.`
- **Proof.** Check `.verify-evidence/verify-skill-proof/$RUN/harness-cli-transcript.log`, `do-ws-transcript.log`, and `cf-smoke.json`.

## Gotchas

- A node id stays bound to its first Ed25519 key. Running `harness login` again with a new config dir and the same id fails with `409 Device ID is already assigned to a registered key`. Use a fresh id or reuse the config dir.
- A newly enrolled node grants nothing. `harness grant` gets `403 Device has not granted the requested scope` until an owner flips the scope on (the Fleet grant switch or `PUT …/grants`).
- `harness grant` prints the request without a `status` field. Read the status from `/api/fleet/lease-requests` (`[{ status, request }]`).
- `harness up` without `--allow-root` sandboxes tools to `<config-dir>/files`. Look for written files there, not in the repo.
- After the CLI journey stops `harness up`, the extra node stays registered and `offline`, so the header `node-count` reads `2/3`. Drive browser journeys before this one, or launch a fresh run.
- The `cf` OAuth token is short-lived. `doctor.mjs` prints `tokenMinutesLeft`. When `cf whoami` fails, run `pnpm exec cf login`. Never fall back to another Cloudflare CLI.
- `deploy.mjs --dry-run` runs a real `cf build` and overwrites `apps/control-plane/.cloudflare/output/`, which is gitignored. It does not upload. Never run `pnpm cf:deploy` without `--dry-run` during verification.
