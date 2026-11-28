import type { LintRepairEntry, TraceFilter, TraceSpan } from "../schemas/traces.js";

export type TracesTab = "spans" | "repairs" | "audit";
export interface SpanKey { traceId: string; spanId: string }

export interface TraceWaterfallRow {
  span: TraceSpan;
  depth: number;
  offsetPct: number;
  widthPct: number;
}

export interface TracesState {
  spans: readonly TraceSpan[];
  standaloneRepairs: readonly LintRepairEntry[];
  filter: TraceFilter;
  activeSpan: SpanKey | null;
  tab: TracesTab;
}

export type TracesAction =
  | { type: "traces/ingest"; spans: readonly TraceSpan[] }
  | { type: "traces/setRepairs"; repairs: readonly LintRepairEntry[] }
  | { type: "traces/setFilter"; filter: TraceFilter }
  | { type: "traces/selectSpan"; span: SpanKey | null }
  | { type: "traces/setTab"; tab: TracesTab }
  | { type: "traces/clear" };

export const initialTracesState: TracesState = {
  spans: [],
  standaloneRepairs: [],
  filter: {},
  activeSpan: null,
  tab: "spans",
};

export function spanKey(span: SpanKey): string {
  return JSON.stringify([span.traceId, span.spanId]);
}

export function tracesReducer(state: TracesState, action: TracesAction): TracesState {
  switch (action.type) {
    case "traces/ingest": {
      const spans = new Map(state.spans.map((span) => [spanKey(span), span]));
      for (const span of action.spans) spans.set(spanKey(span), span);
      return { ...state, spans: [...spans.values()] };
    }
    case "traces/setRepairs":
      return { ...state, standaloneRepairs: action.repairs };
    case "traces/setFilter":
      return { ...state, filter: action.filter };
    case "traces/selectSpan":
      return { ...state, activeSpan: action.span };
    case "traces/setTab":
      return { ...state, tab: action.tab };
    case "traces/clear":
      return { ...state, spans: [], standaloneRepairs: [], activeSpan: null };
  }
}

export function selectFilteredSpans(state: TracesState): TraceSpan[] {
  const { filter } = state;
  const query = filter.query?.trim().toLowerCase();
  return state.spans.filter((span) =>
    (filter.traceId === undefined || span.traceId === filter.traceId) &&
    (filter.service === undefined || span.service === filter.service) &&
    (filter.status === undefined || span.status === filter.status) &&
    (filter.nodeId === undefined || span.nodeId === filter.nodeId) &&
    (filter.provider === undefined || span.provider === filter.provider) &&
    (filter.model === undefined || span.model === filter.model) &&
    (filter.fromMs === undefined || span.endTimeMs >= filter.fromMs) &&
    (filter.toMs === undefined || span.startTimeMs <= filter.toMs) &&
    (!filter.repairedOnly || span.lintRepairs.length > 0) &&
    (!query || [span.name, span.service, span.traceId, span.spanId].some((value) => value.toLowerCase().includes(query))),
  );
}

export function selectActiveSpan(state: TracesState): TraceSpan | null {
  if (!state.activeSpan) return null;
  const key = spanKey(state.activeSpan);
  return state.spans.find((span) => spanKey(span) === key) ?? null;
}

export function selectTraceKpis(state: TracesState) {
  const spans = selectFilteredSpans(state);
  let totalTokens = 0;
  let repairCount = 0;
  let errors = 0;
  for (const span of spans) {
    totalTokens += (span.tokensIn ?? 0) + (span.tokensOut ?? 0);
    repairCount += span.lintRepairs.length;
    if (span.status === "error") errors++;
  }
  const durations = spans.map((span) => span.durationMs).sort((left, right) => left - right);
  const p95LatencyMs = durations[Math.ceil(durations.length * 0.95) - 1] ?? 0;
  return { totalTokens, p95LatencyMs, repairCount, errorRate: spans.length ? errors / spans.length : 0 };
}

function compareSpans(left: TraceSpan, right: TraceSpan): number {
  return left.startTimeMs - right.startTimeMs || left.name.localeCompare(right.name);
}

/** Groups spans by trace, orders parent-first via DFS with cycle avoidance, and computes bar percentages. */
export function selectTraceWaterfall(spans: readonly TraceSpan[]): TraceWaterfallRow[] {
  const traces = Map.groupBy(spans, (span) => span.traceId);
  const ordered = [...traces.values()].sort((left, right) =>
    Math.max(...right.map((span) => span.startTimeMs)) - Math.max(...left.map((span) => span.startTimeMs)),
  );
  return ordered.flatMap((group) => {
    const start = Math.min(...group.map((span) => span.startTimeMs));
    const end = Math.max(...group.map((span) => span.endTimeMs));
    const window = Math.max(1, end - start);
    const ids = new Set(group.map((span) => span.spanId));
    const children = Map.groupBy(group, (span) =>
      span.parentSpanId && ids.has(span.parentSpanId) && span.parentSpanId !== span.spanId ? span.parentSpanId : "",
    );
    const visited = new Set<string>();
    const rows: TraceWaterfallRow[] = [];

    const visit = (span: TraceSpan, depth: number) => {
      if (visited.has(span.spanId)) return;
      visited.add(span.spanId);
      const offsetPct = ((span.startTimeMs - start) / window) * 100;
      const widthPct = Math.min(100, Math.max(1.5, (span.durationMs / window) * 100));
      rows.push({ span, depth, offsetPct, widthPct });
      const nested = [...(children.get(span.spanId) ?? [])].sort(compareSpans);
      for (const child of nested) visit(child, depth + 1);
    };

    const roots = [...(children.get("") ?? [])].sort(compareSpans);
    for (const root of roots) visit(root, 0);

    const cyclic = group.filter((span) => !visited.has(span.spanId)).sort(compareSpans);
    for (const span of cyclic) visit(span, 0);

    return rows;
  });
}

export function selectTraceRepairs(
  spans: readonly TraceSpan[],
  standaloneRepairs: readonly LintRepairEntry[] = [],
): LintRepairEntry[] {
  const seen = new Set<string>();
  const entries: LintRepairEntry[] = [];
  for (const span of spans) {
    for (const repair of span.lintRepairs) {
      seen.add(repair.id);
      entries.push({ traceId: span.traceId, spanId: span.spanId, repair });
    }
  }
  for (const entry of standaloneRepairs) {
    if (seen.has(entry.repair.id)) continue;
    seen.add(entry.repair.id);
    entries.push(entry);
  }
  return entries;
}
