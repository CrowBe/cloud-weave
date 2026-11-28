import {
  selectActiveSpan, selectFilteredSpans, selectTraceKpis, selectTraceRepairs, selectTraceWaterfall, spanKey,
} from "@cloud-weave/protocol";
import type { IamAuditLog, LintRepairEntry, TracesState, TracesTab } from "@cloud-weave/protocol";
import { useEffect, useId, useState } from "react";
import type { CSSProperties, KeyboardEvent } from "react";
import { formatMs, formatUtc, json, ModalDialog, StatusPill } from "../components/primitives.js";
import type { ControlPlaneCommands } from "../state/controller.js";

const tabs: readonly { id: TracesTab; label: string }[] = [
  { id: "spans", label: "OpenTelemetry spans" },
  { id: "repairs", label: "Fuzzy lint repairs" },
  { id: "audit", label: "IAM audit logs" },
];

function RepairDiff({ entry }: { entry: LintRepairEntry }) {
  const { repair, traceId } = entry;
  return (
    <li className="repair panel" data-testid={`repair-item-${repair.id}`}>
      <header className="repair-head">
        <span className="mono path" data-testid="repair-path">{repair.path}</span>
        <StatusPill tone="violet">{repair.reason}</StatusPill>
      </header>
      <p className="mono dim small">{repair.toolName}{traceId ? ` · trace ${traceId.slice(0, 8)}` : ""}</p>
      <div className="diff">
        <div className="diff-side diff-before"><span className="diff-label">original</span><pre className="mono">{json(repair.before)}</pre></div>
        <div className="diff-side diff-after"><span className="diff-label">repaired</span><pre className="mono">{json(repair.after)}</pre></div>
      </div>
    </li>
  );
}

export interface TracesViewProps {
  traces: TracesState;
  auditLog: readonly IamAuditLog[];
  refreshing: boolean;
  commands: ControlPlaneCommands["traces"];
}

export function TracesView({ traces, auditLog, refreshing, commands }: TracesViewProps) {
  const searchId = useId();
  // Rows render from a pinned set of spans; newer spans wait behind "Show new" so they never shove rows down.
  const [pinned, setPinned] = useState<ReadonlySet<string> | null>(() => refreshing ? null : new Set(traces.spans.map(spanKey)));
  useEffect(() => {
    if (!refreshing && pinned === null) setPinned(new Set(traces.spans.map(spanKey)));
  }, [pinned, refreshing, traces.spans]);

  const unseen = pinned ? traces.spans.filter((span) => !pinned.has(spanKey(span))).length : 0;
  const filteredSpans = selectFilteredSpans(traces);
  const visibleSpans = pinned ? filteredSpans.filter((span) => pinned.has(spanKey(span))) : [];
  const kpis = selectTraceKpis(traces);
  const active = selectActiveSpan(traces);
  const services = [...new Set(traces.spans.map((span) => span.service))].sort();
  const repairs = selectTraceRepairs(traces.spans, traces.standaloneRepairs);
  const rows = selectTraceWaterfall(visibleSpans);
  const filter = traces.filter;
  const repairedOnly = Boolean(filter.repairedOnly);

  const onTabKey = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    const delta = event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0;
    if (!delta) return;
    const next = tabs[(index + delta + tabs.length) % tabs.length];
    if (!next) return;
    commands.setTab(next.id);
    document.getElementById(`tab-${next.id}`)?.focus();
  };

  return (
    <section className="view" data-testid="view-traces" aria-labelledby="traces-title">
      <header className="view-head">
        <div>
          <h1 id="traces-title">Unified trace explorer</h1>
          <p className="dim">Spans, PayloadLinter repairs and IAM decisions from the WorkspaceDO.</p>
        </div>
      </header>
      <ul className="kpis" data-testid="trace-kpis" aria-label="Trace metrics">
        <li data-testid="kpi-spans"><span className="kpi-label">Total spans</span><strong className="mono">{filteredSpans.length}</strong></li>
        <li data-testid="kpi-tokens"><span className="kpi-label">Total tokens</span><strong className="mono">{kpis.totalTokens.toLocaleString("en-US")}</strong></li>
        <li data-testid="kpi-p95"><span className="kpi-label">P95 latency</span><strong className="mono">{formatMs(kpis.p95LatencyMs)}</strong></li>
        <li data-testid="kpi-repairs"><span className="kpi-label">Lint repairs</span><strong className="mono">{kpis.repairCount}</strong></li>
        <li data-testid="kpi-audit"><span className="kpi-label">Audit events</span><strong className="mono">{auditLog.length}</strong></li>
      </ul>
      <div className="tabs" role="tablist" aria-label="Trace sources">
        {tabs.map((tab, index) => (
          <button key={tab.id} id={`tab-${tab.id}`} type="button" role="tab" className="tab" data-testid={`tab-${tab.id}`}
            aria-selected={traces.tab === tab.id} aria-controls={`panel-${tab.id}`} tabIndex={traces.tab === tab.id ? 0 : -1}
            onClick={() => commands.setTab(tab.id)} onKeyDown={(event) => onTabKey(event, index)}>
            {tab.label}
            <span className="mono dim tab-count">{tab.id === "spans" ? traces.spans.length : tab.id === "repairs" ? repairs.length : auditLog.length}</span>
          </button>
        ))}
      </div>

      <section id="panel-spans" role="tabpanel" aria-labelledby="tab-spans" hidden={traces.tab !== "spans"} className="panel">
        <div className="trace-toolbar">
          <label className="field grow" htmlFor={searchId}>
            <span className="visually-hidden">Search spans</span>
            <input id={searchId} type="search" data-testid="trace-search" placeholder="Search name, service, trace or span ID" value={filter.query ?? ""}
              onChange={(event) => commands.setFilter({ ...filter, query: event.currentTarget.value || undefined })} />
          </label>
          <label className="field inline">
            <span>Status</span>
            <select data-testid="trace-status-filter" value={filter.status ?? ""}
              onChange={(event) => {
                const value = event.currentTarget.value;
                commands.setFilter({ ...filter, status: value === "ok" || value === "error" || value === "unset" ? value : undefined });
              }}>
              <option value="">All</option><option value="ok">ok</option><option value="error">error</option><option value="unset">unset</option>
            </select>
          </label>
          <label className="field inline">
            <span>Service</span>
            <select data-testid="trace-service-filter" value={filter.service ?? ""}
              onChange={(event) => commands.setFilter({ ...filter, service: event.currentTarget.value || undefined })}>
              <option value="">All</option>
              {services.map((service) => <option key={service} value={service}>{service}</option>)}
            </select>
          </label>
          <button type="button" className="btn btn-ghost new-spans" data-testid="trace-show-new" disabled={unseen === 0}
            onClick={() => setPinned(new Set(traces.spans.map(spanKey)))}>
            {unseen ? `Show ${unseen} new span${unseen === 1 ? "" : "s"}` : "Up to date"}
          </button>
          <label className="check">
            <input type="checkbox" data-testid="trace-repaired-only" checked={repairedOnly}
              onChange={(event) => commands.setFilter({ ...filter, repairedOnly: event.currentTarget.checked || undefined })} />
            <span>Repaired only</span>
          </label>
        </div>
        {pinned === null ? <div className="table-loading" aria-busy="true"><p className="empty">Loading spans…</p></div> : (
          <div className="table-wrap" role="region" aria-labelledby="span-caption" tabIndex={0}>
            <table className="data-table span-table" data-testid="span-table">
              <caption id="span-caption">Waterfall of {rows.length} spans</caption>
              <thead>
                <tr><th scope="col">Span</th><th scope="col">Service</th><th scope="col">Status</th><th scope="col">Duration</th><th scope="col">Tokens</th><th scope="col">Waterfall</th></tr>
              </thead>
              <tbody>
                {rows.map(({ span, depth, offsetPct, widthPct }) => (
                  <tr key={spanKey(span)} data-testid={`span-row-${span.spanId}`} data-span-name={span.name}>
                    <th scope="row" style={{ "--depth": depth } as CSSProperties}>
                      <button type="button" className="link" data-testid={`span-inspect-${span.spanId}`}
                        onClick={() => commands.selectSpan({ traceId: span.traceId, spanId: span.spanId })}>
                        <span className="mono">{span.name}</span>
                      </button>
                      {span.lintRepairs.length ? <StatusPill tone="violet">{span.lintRepairs.length} repaired</StatusPill> : null}
                    </th>
                    <td data-label="Service" className="mono">{span.service}</td>
                    <td data-label="Status"><StatusPill tone={span.status === "error" ? "crimson" : span.status === "ok" ? "emerald" : "muted"}>{span.status}</StatusPill></td>
                    <td data-label="Duration" className="mono num">{formatMs(span.durationMs)}</td>
                    <td data-label="Tokens" className="mono num">{(span.tokensIn ?? 0) + (span.tokensOut ?? 0)}</td>
                    <td data-label="Waterfall" className="bar-cell">
                      <span className="bar-track" aria-hidden="true">
                        <span className={`bar bar-${span.status}`} style={{ "--offset": `${offsetPct}%`, "--width": `${Math.min(widthPct, 100 - offsetPct)}%` } as CSSProperties} />
                      </span>
                      <span className="visually-hidden">starts {offsetPct.toFixed(0)}% into the trace</span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            {rows.length === 0 ? <p className="empty">No spans match the current filters.</p> : null}
          </div>
        )}
      </section>

      <section id="panel-repairs" role="tabpanel" aria-labelledby="tab-repairs" hidden={traces.tab !== "repairs"} className="panel">
        <ul className="repair-list" data-testid="repair-list">
          {repairs.map((entry) => (
            <RepairDiff key={`${entry.traceId ?? ""}:${entry.spanId ?? ""}:${entry.repair.id}`} entry={entry} />
          ))}
        </ul>
        {repairs.length === 0 ? <p className="empty">No PayloadLinter repairs recorded yet.</p> : null}
      </section>

      <section id="panel-audit" role="tabpanel" aria-labelledby="tab-audit" hidden={traces.tab !== "audit"} className="panel">
        <div className="table-wrap" role="region" aria-labelledby="audit-caption" tabIndex={0}>
          <table className="data-table audit-table" data-testid="audit-table">
            <caption id="audit-caption">{auditLog.length} IAM decisions</caption>
            <thead><tr><th scope="col">Time</th><th scope="col">Actor</th><th scope="col">Permission</th><th scope="col">Outcome</th><th scope="col">Target</th></tr></thead>
            <tbody>
              {[...auditLog].sort((a, b) => b.timestampMs - a.timestampMs).map((entry) => (
                <tr key={entry.id} data-testid="audit-row" data-outcome={entry.outcome}>
                  <th scope="row" className="mono">{formatUtc(entry.timestampMs)}</th>
                  <td data-label="Actor" className="mono">{entry.actorId}</td>
                  <td data-label="Permission" className="mono">{entry.permission}</td>
                  <td data-label="Outcome"><StatusPill tone={entry.outcome === "allowed" ? "emerald" : "crimson"}>{entry.outcome}</StatusPill></td>
                  <td data-label="Target" className="mono wrap">{entry.targetId ?? "—"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      <ModalDialog open={Boolean(active)} onClose={() => commands.selectSpan(null)} title={active?.name ?? "Span"} testId="span-detail-dialog" wide>
        {active ? (
          <>
            <dl className="kv kv-stack">
              <div><dt>Trace</dt><dd className="mono wrap">{active.traceId}</dd></div>
              <div><dt>Span</dt><dd className="mono wrap" data-testid="span-detail-id">{active.spanId}</dd></div>
              <div><dt>Parent</dt><dd className="mono wrap">{active.parentSpanId ?? "root"}</dd></div>
              <div><dt>Service · kind</dt><dd className="mono">{active.service} · {active.kind}</dd></div>
              <div><dt>Start</dt><dd className="mono">{formatUtc(active.startTimeMs)}</dd></div>
              <div><dt>Duration</dt><dd className="mono">{formatMs(active.durationMs)}</dd></div>
              {active.provider ? <div><dt>Model</dt><dd className="mono">{active.provider} · {active.model}</dd></div> : null}
              {active.nodeId ? <div><dt>Node</dt><dd className="mono">{active.nodeId}</dd></div> : null}
              <div><dt>Tokens in / out</dt><dd className="mono">{active.tokensIn ?? 0} / {active.tokensOut ?? 0}</dd></div>
            </dl>
            <h2>Attributes</h2>
            <pre className="mono code-block" tabIndex={0}>{json(active.attributes)}</pre>
            {active.lintRepairs.length ? (
              <>
                <h2>Lint repairs</h2>
                <ul className="repair-list">
                  {active.lintRepairs.map((repair) => (
                    <RepairDiff key={repair.id} entry={{ traceId: active.traceId, spanId: active.spanId, repair }} />
                  ))}
                </ul>
              </>
            ) : null}
          </>
        ) : null}
      </ModalDialog>
    </section>
  );
}
