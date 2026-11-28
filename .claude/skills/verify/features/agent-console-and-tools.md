# Agent console and tools

The Console view (`/console`) is a chat session backed by a `SessionDO` Agent WebSocket. A user sends a prompt and watches the turn stream in: thoughts, the ModelRouter badge, the NodeScheduler breakdown, pinned tools, and the PayloadLinter's auto-repairs of a malformed tool call. When the GuardrailScorer rates the call high risk, the turn pauses behind a JIT approval banner. Approving mints a lease, the turn resumes on its own, and the tool really runs on the mock node and writes a file there.

## Sub-features

- `console-session`: New session creates a session, and the Agent socket reads `ws open`.
- `console-presets`: quick prompt buttons fill `console-input`.
- `console-stream`: the user message, the thought block, and the assistant text stream into `console-transcript` (`aria-live="polite"`).
- `console-routing`: `routing-badge` shows `local_node` at `arch-hypr-gpu01`.
- `console-schedule`: `node-schedule-panel` scores both nodes with factors such as `loadedInVram`.
- `console-pinned-tools`: 3 to 6 pinned tools, including `fs.write`.
- `console-lint-repair`: `lint-repair-badge` reads `auto-repaired 3 fields`.
- `console-guardrail-pause`: `guardrail-approval-banner` is `pending` with `high risk`, `fs.write`, and `cloud-weave-demo.txt`, and `run-status` reads `awaiting approval`.
- `console-guardrail-approve`: Approve & Execute resolves the banner `approved`. `tool-result` is `ok`, and the run is `done`.
- `console-guardrail-deny`: Deny (`guardrail-deny`) resolves the banner `denied`.
- `console-node-execution`: the approved `fs.write` writes `cloud-weave-demo.txt` on `arch-hypr-gpu01`.

## How to get to it (user POV)

- Open `/console`, or choose **Console** in the primary nav (`nav-console`).
- Choose New session (`console-new-session`) or pick one in `session-switcher`.
- Click a preset (`console-preset-0` is `Write the Cloud Weave demo file using fs.write.`), or type in `console-input`, then choose Send (`console-send`).
- In the guardrail banner, choose `Approve & Execute` (`guardrail-approve`) or `Deny` (`guardrail-deny`).

## Driving it with drive-feature.mjs

Preconditions:

- Baseline state, with both mock nodes online.
- No active lease on `arch-hypr-gpu01`. The journey clicks `lease-revoke-all` on `/fleet` first.

- **Clear leases.** Run `node .claude/skills/verify/scripts/drive-feature.mjs --run-id "$RUN" --feature agent-console-and-tools`. The journey opens `/fleet` and clicks `lease-revoke-all`. `notice-status` contains `Revoked`.
- **Open Console.** The journey clicks `nav-console`. `view-console` is visible, and `nav-console` has `aria-current="page"`.
- **New session.** The journey clicks `console-new-session`. The `session-switcher` value changes, and `console-socket-status` reads `ws open`. The journey captures `before.png`.
- **Send preset.** The journey clicks `console-preset-0`, and `console-input` holds the fs.write prompt. It clicks `console-send`. Then:
  - `thought-block` contains `Checking capability access.`;
  - `routing-badge` contains `arch-hypr-gpu01`;
  - `node-schedule-panel` lists `macbook-m4-max`;
  - `lint-repair-badge` reads `auto-repaired 3 fields`;
  - `guardrail-approval-banner` is `pending` and contains `high risk`;
  - `run-status` reads `awaiting approval`.

  The journey captures `paused.png`.
- **Approve & Execute.** The journey clicks `guardrail-approve`. The banner turns `approved`, `tool-result` has `data-status="ok"`, `tool-output-panel` shows `bytesWritten` and `cloud-weave-demo.txt`, and `console-run` has `data-status="done"`. The journey captures `after.png`.
- **Side effect on the node.** The journey reads `$TMPDIR/cloud-weave-verify-$RUN/fleet/arch-hypr-gpu01/files/cloud-weave-demo.txt`, which contains exactly `Cloud Weave verified`.
- **Release the lease.** The journey clicks `nav-fleet`, then `lease-revoke-all`. `notice-status` contains `Revoked 1 active lease`.
- **WebSocket proof.** Run `node .claude/skills/verify/scripts/live-check.mjs --run-id "$RUN" --suite do-ws`. In `do-ws-transcript.log`:
  - the SessionDO events run `routing_badge … lint_repair ×3 … guardrail_approval_required`, then `guardrail_approval_resolved`, `tool_invoke`, `tool_result`, and `done` after the owner approves;
  - a viewer's approve returns `403`.
- **Proof.** Check `.verify-evidence/verify-skill-proof/$RUN/agent-console-and-tools/{desktop,mobile}/{before,paused,after}.png`, `aria.yml`, and a `steps.json` with `nodeFileContent`.

## Gotchas

- An active `device:exec` lease left by another journey lets the turn run without a guardrail pause, which hides `console-guardrail-pause`. Always revoke all leases first.
- The approval mints a real lease. If it is not revoked afterwards, the next console or fleet journey starts in a different state.
- Inference is mocked (`CLOUD_WEAVE_MOCK_INFERENCE=1`), so the fs.write intent and its 3 malformed fields (`$tool`, `$arguments`, `$arguments.pth`) are deterministic. With real inference the repair count varies, so do not assert 3.
- The thought `<details>` is open only while the run is streaming. Assert its text, not its visibility.
- The `Deny` path is not part of the scripted journey. To verify it, send a second preset and click `guardrail-deny`, then expect the banner `data-status="denied"` and no new file on the node.
