# Fleet and leases

The Fleet view (`/fleet`) shows each enrolled device node live: its OS and compositor, GPU and VRAM telemetry, power source, local runtimes, and Ed25519 key fingerprint. It is where an owner edits per-device grants and runs just-in-time (JIT) capability leases: request, approve or deny, watch the TTL count down, and revoke one lease or all of them. A `viewer` sees the same fleet with every mutating control locked.

## Sub-features

- `fleet-live-nodes`: node cards for `arch-hypr-gpu01` and `macbook-m4-max` with `online` status and a `2/2` header count.
- `fleet-telemetry`: GPU name, VRAM percentage, power source, platform runtimes (`gemini`, `codex`, `MLX`, `Wayland`, `Hyprland`).
- `fleet-fingerprint`: Ed25519 fingerprint rendered as eight hex byte pairs.
- `fleet-grants`: per-device grant switches (`device:exec`, `device:inference`, `device:admin`) that persist.
- `fleet-lease-request`: `grant-dialog` creates a `pending` lease request.
- `fleet-lease-approve`: Approve mints an `active` lease with a TTL countdown.
- `fleet-lease-deny`: Deny marks a request `denied`.
- `fleet-lease-revoke`: Revoke on one lease, and `lease-revoke-all` for every active lease.
- `fleet-lease-expiry`: a 60 s lease turns `expired` when the clock passes its TTL, with no polling.
- `fleet-rbac-viewer`: the `viewer` role locks the controls and sends no mutating requests.

## How to get to it (user POV)

- Open `http://127.0.0.1:<port>/fleet`, or choose **Fleet** in the primary nav (`data-testid="nav-fleet"`). `/` also lands here.
- Choose **Request lease** (`open-grant-dialog`) to open the request dialog.
- Use the role select in the status bar (`role-switcher`) to act as `viewer`.
- Read the live telemetry rail (`aria-label="Fleet telemetry"`, `rail-active-leases`) on wide layouts.

## Driving it with drive-feature.mjs

Preconditions:

- Baseline state from `features/README.md`, and doctor shows both nodes online.
- No lease in the workspace with a reason starting `verify <run-id>`.

- **Open Fleet.** Run `node .claude/skills/verify/scripts/drive-feature.mjs --run-id "$RUN" --feature fleet-and-leases`. The journey opens `/fleet`. `view-fleet` is visible, `clock` reads `2026-11-27 10:0…`, and `node-count` reads `2/2`.
- **Live nodes.** `node-status-arch-hypr-gpu01` and `node-status-macbook-m4-max` read `online`. `node-card-arch-hypr-gpu01` contains `NVIDIA GeForce RTX 4090`. `node-vram-pct-arch-hypr-gpu01` matches `^\d{1,3}%$`. `node-power-macbook-m4-max` contains `Battery`. `node-fingerprint-arch-hypr-gpu01` matches `Ed25519 xx:xx:xx:xx:xx:xx:xx:xx`.
- **Grant round trip.** The journey unchecks and re-checks `grant-toggle-macbook-m4-max-device:admin` (`role="switch"`). The switch ends checked.
- **Request lease.** The journey clicks `open-grant-dialog`, then fills `grant-device`=`arch-hypr-gpu01`, `grant-scope-device:exec`, `grant-duration`=`300000`, and `grant-reason`, and clicks `grant-submit`. `grant-dialog` closes, and a `lease-request-<id>` row containing the reason has `data-status="pending"`.
- **Approve.** The journey clicks the button named `Approve` in that row. The request turns `approved`, the matching `[data-request-id]` lease row is `active`, and `lease-ttl-<id>` reads `4:5x` or `5:00`.
- **Revoke one.** The journey clicks the button named `Revoke` on the lease. The lease row turns `revoked`.
- **Deny.** The journey requests `device:inference` on `macbook-m4-max` for 60 s and clicks `Deny`. The row turns `denied`.
- **TTL expiry.** The journey requests and approves a 60 s lease, then runs `page.clock.fastForward("01:05")`. The lease row turns `expired`, and its TTL reads `—`.
- **Revoke all.** The journey clicks `lease-revoke-all`. `notice-status` contains `Revoked`.
- **Viewer lock.** The journey selects `viewer` in `role-switcher`. `permission-note` has `data-locked="true"`. `lease-revoke-all` and `open-grant-dialog` have `aria-disabled="true"`, and the grant switches are disabled. Force-clicking both buttons opens no dialog and sends no non-GET request.
- **Side effect.** `GET /api/fleet/leases?deviceId=arch-hypr-gpu01` returns the approved lease as `revoked`. `GET /api/traces/audit?permission=fleet:approve_lease` has at least one row.
- **Proof.** Check `.verify-evidence/verify-skill-proof/$RUN/fleet-and-leases/{desktop,mobile}/` for `before.png`, `after.png`, `aria.yml`, and `steps.json`. The `sideEffects` field in `steps.json` holds `storedLeaseStatus: "revoked"`.

## Gotchas

- Lease rows match by reason text, so reasons must be unique per run and viewport. The journey embeds the run id and viewport.
- The TTL display uses the frozen browser clock plus the server offset. Without `page.clock.install` at the seed epoch, TTL assertions drift, and `fastForward` does not expire anything.
- Locked controls use `aria-disabled`, not `disabled`, so they stay focusable. A normal Playwright click waits forever, so use `{ force: true }` to prove that they do nothing.
- A lease left active by an earlier journey makes the console guardrail skip its pause. Click `lease-revoke-all` before you drive the console.
- `node-count` counts online nodes over all nodes. A `harness login` node from the CLI journey that is now offline makes it read `2/3`, so drive the CLI journey last or on a fresh run.
