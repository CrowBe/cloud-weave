# Trace explorer and audit

The Traces view (`/traces`) is the observability surface. It has a KPI strip (spans, tokens, p95 latency, repairs, audit rows), an OpenTelemetry-style span table with a waterfall, free-text search, and status, service, and repaired-only filters. A native `<dialog>` shows span details, a Repairs tab lists the PayloadLinter diffs (original vs repaired), and an Audit tab lists the IAM decisions recorded by the workspace.

## Sub-features

- `traces-kpis`: `trace-kpis` with `kpi-spans` (non-zero), `kpi-tokens`, `kpi-p95` (`<n> ms|s`), `kpi-repairs` (at least 3), and `kpi-audit` (more than 0).
- `traces-span-table`: `span-table` rows (`tr[data-span-name]`) for `session.turn`, `session.route`, `session.lint`, `session.guardrail`, and `device.invoke`.
- `traces-search`: typing in `trace-search` filters the rows to matching span names.
- `traces-filters`: `trace-status-filter`, `trace-service-filter`, `trace-repaired-only`, and `trace-show-new`.
- `traces-span-dialog`: the row button opens `span-detail-dialog` (`<dialog>`, H1 = span name). Escape or `span-detail-dialog-close` closes it.
- `traces-repairs`: `tab-repairs` shows `repair-list` items with `repair-path` values `$tool`, `$arguments`, and `$arguments.pth`, each with original and repaired values.
- `traces-audit`: `tab-audit` shows `audit-table` rows including `fleet:approve_lease` and `device:register`.

## How to get to it (user POV)

- Open `/traces`, or choose **Traces** in the primary nav (`nav-traces`).
- Use the tab list `Trace sources` (`role="tablist"`): `tab-spans`, `tab-repairs`, and `tab-audit`.
- Click the inspect button on a span row (`span-inspect-<spanId>`) to open its details.

## Driving it with drive-feature.mjs

Preconditions:

- Baseline state, plus at least one completed guarded turn. The seed includes demo spans. Running the `agent-console-and-tools` journey first adds fresh `device.invoke` and `session.lint` spans.

- **Open Traces.** Run `node .claude/skills/verify/scripts/drive-feature.mjs --run-id "$RUN" --feature trace-explorer-and-audit`. `view-traces` is visible, and the journey captures `before.png`.
- **KPIs.** `kpi-spans strong` is not `0`, and the step records the full `trace-kpis` text.
- **Search.** The journey types `device.invoke` into `trace-search` with key events. Every `span-table tbody tr` has `data-span-name="device.invoke"`.
- **Span dialog.** The journey clicks the first row's button. `span-detail-dialog` is visible and contains `arch-hypr-gpu01`. The journey captures `span-dialog.png`.
- **Close.** The journey presses `Escape`, and `span-detail-dialog` is hidden.
- **Repairs.** The journey clicks `tab-repairs`. The `repair-path` texts include `$tool`, `$arguments`, and `$arguments.pth`.
- **Audit.** The journey clicks `tab-audit`. `audit-table` contains `device:register`, and the step records the `audit-row` count.
- **API cross-check.** `GET /api/traces?traceId=<runId>`, `GET /api/traces/repairs?traceId=<runId>`, and `GET /api/traces/audit?permission=fleet:approve_lease` return the same data. `live-check.mjs --suite do-ws` asserts the first two for its own turn.
- **Proof.** Check `.verify-evidence/verify-skill-proof/$RUN/trace-explorer-and-audit/{desktop,mobile}/{before,span-dialog,after}.png`, `aria.yml`, and `steps.json`.

## Gotchas

- `fill()` on `trace-search` skips key events, so the browser does not treat the re-render as user-initiated, and that skews the interaction latency numbers in `pnpm verify:ui`. Use `pressSequentially`.
- Clear the search with `ControlOrMeta+a` then `Backspace` before you switch to the filters. Otherwise the repaired-only filter combines with the search and can show zero rows.
- `trace-show-new` is always rendered, but it is disabled and reads `Up to date` until new spans arrive while the list is open. Then it reads `Show <n> new span(s)`. Do not expect it to be enabled on a fresh load.
- Audit rows for `fleet:approve_lease` exist only after a lease approval in this run's state. Drive `fleet-and-leases` or `agent-console-and-tools` first.
