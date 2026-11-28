# Cloud Weave verification map

This directory is the maintained source for verifying what a Cloud Weave user can see and do. Read the index before you drive the app. Then use the matching feature file as the recipe. The harness is the set of helper scripts in `../scripts/`, run from the repo root with one shared `--run-id`.

## Baseline preconditions

- Launch with `node .claude/skills/verify/scripts/launch.mjs --run-id "$RUN" --port 8788`. That gives a disposable state at `$TMPDIR/cloud-weave-verify-$RUN/` and the control plane at `http://127.0.0.1:8788`. Use the default port 8787 only when you will not run `pnpm verify:ui` in the same proof.
- The workspace is seeded with `POST /api/seed {"nowMs":1795773600000}` (`2026-11-27T10:00:00Z`). The seed contains:
  - devices `arch-hypr-gpu01` (Arch Wayland/Hyprland, NVIDIA GeForce RTX 4090) and `macbook-m4-max` (macOS, MLX, Apple M4 Max 40-core GPU, battery);
  - one demo session;
  - provider cards `codex`, `gemini`, `workers_ai`, and `local_node`.
- The mock fleet (`harness mock-fleet`) has both nodes `online` with Ed25519 keys.
- `node .claude/skills/verify/scripts/doctor.mjs --run-id "$RUN"` prints no FAIL lines.
- Never drive an instance that this run did not launch.

## Driving conventions

- Start every recipe from the baseline state unless its preconditions say otherwise.
- Prefer `data-testid` handles and ARIA roles and names (`getByRole("button", { name: "Approve" })`) over CSS classes or DOM position.
- Install `page.clock` at `2026-11-27T10:00:00Z` before the first navigation. Lease TTLs and the header clock (`data-testid="clock"`) depend on it.
- Type with real key events (`pressSequentially`) where the app reacts to typing, such as trace search.
- Run browser journeys through `drive-feature.mjs`. Run WebSocket and Durable Object checks and the CLI through `live-check.mjs`. Run Cloudflare checks through `cf-smoke.mjs`. Use `pnpm exec cf ...` only, never another Cloudflare CLI.
- Treat every command, test id, and quoted string as literal.
- The default role is `owner`. Switch with `data-testid="role-switcher"`, and switch back to `owner` after any viewer check.

## Proof and skip reporting

- Capture the user action and the resulting state, not only the final screen. `steps.json` records both for each step.
- UI proof includes `before.png`, `after.png`, and an ARIA snapshot (`aria.yml`) with the Cloud Weave app chrome visible, for both `desktop` (1440x900) and `mobile` (390x844).
- CLI proof includes the command, stdout, stderr, and exit code (`harness-cli-transcript.log`).
- Mutation proof includes a second view of the stored value: the API, the node's filesystem, or a page reload.
- Record the feature file and entry point with every artifact. The helpers write to `.verify-evidence/verify-skill-proof/<run-id>/<feature>/<viewport>/`.
- If a path is unreachable, report the attempted command and the unmet precondition.
- Do not report a skipped entry point as verified through a different path.
- Zero console errors, page errors, and HTTP 5xx responses are part of every UI proof.

## Feature entry contract

Each feature file starts with an H1 title and one paragraph that describes the user-visible behavior. It then uses exactly four H2 sections in this order:

1. `Sub-features`: short IDs, with one line for each behavior.
2. `How to get to it (user POV)`: every user entry point.
3. `Driving it with <harness>`: starts with `Preconditions:`, then labeled bullets that pair each user action with an exact command or handle and its observable result.
4. `Gotchas`: traps that can waste or invalidate a verification run.

Keep implementation details out of the map. Name only user paths, stable handles, required state, commands, and observable proof.

## Features

- [Fleet and leases](./fleet-and-leases.md) covers the live nodes, GPU/VRAM telemetry, grants, the JIT lease request/approve/deny/revoke lifecycle, clock-driven TTL expiry, and the viewer lock.
- [Provider auth and routing](./provider-auth-and-routing.md) covers Codex and Gemini PKCE OAuth connect, test, and disconnect, the AES-GCM vault badge, and routing policy persistence.
- [Agent console and tools](./agent-console-and-tools.md) covers SessionDO WebSocket streaming, thoughts, routing and schedule panels, pinned tools, PayloadLinter repairs, and the GuardrailScorer JIT pause and resume with real node execution.
- [Trace explorer and audit](./trace-explorer-and-audit.md) covers the KPI strip, span table search and filters, the span detail `<dialog>`, lint repair diffs, and IAM audit logs.
- [harness-node CLI](./harness-node-cli.md) covers `harness login`, `up`, `grant`, `revoke --all`, `mock-fleet`, lease verification with a 403 after revocation, the forged Ed25519 handshake, and the `cf` smoke checks.
