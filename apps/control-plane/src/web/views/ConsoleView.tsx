import { selectActiveSession, selectOutputLines, selectTranscriptMessages } from "@cloud-weave/protocol";
import type { ConsoleRun, ConsoleState, Role, SessionMessage, SessionSummary } from "@cloud-weave/protocol";
import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import type { KeyboardEvent } from "react";
import { GatedButton, json, PermissionNote, StatusPill } from "../components/primitives.js";
import type { ControlPlaneCommands, PendingOp } from "../state/controller.js";
import type { SocketStatus } from "../transport.js";

const presets = [
  "Write the Cloud Weave demo file using fs.write.",
  "List the files in the GPU node workspace.",
  "Snapshot the isolated browser on the Mac.",
] as const;

function Message({ message }: { message: SessionMessage }) {
  return (
    <li className={`msg msg-${message.role}`} data-testid={`message-${message.role}`}>
      <span className="msg-role mono">{message.role}</span>
      <p className={message.role === "tool" ? "mono wrap" : undefined}>{message.content}</p>
    </li>
  );
}

interface RunCardProps {
  run: ConsoleRun;
  canApprove: boolean;
  reasonId: string;
  isPending: (op: PendingOp) => boolean;
  onApprove: (approvalId: string) => void;
  onDeny: (approvalId: string) => void;
}

function RunCard({ run, canApprove, reasonId, isPending, onApprove, onDeny }: RunCardProps) {
  const pending = run.approvals.filter((approval) => approval.status === "pending");
  return (
    <li className="run" data-testid="console-run" data-status={run.status}>
      {run.thought ? (
        <details className="thought" data-testid="thought-block" open={run.status === "streaming"}>
          <summary><span className="mono">Thought trace</span> <span className="dim">{run.thought.length} chars</span></summary>
          <p>{run.thought}</p>
        </details>
      ) : null}
      {run.text ? <p className="msg msg-assistant run-text" data-testid="run-text">{run.text}</p> : null}
      {run.repairs.length ? (
        <details className="lint" data-testid="lint-repair-badge">
          <summary>
            <StatusPill tone="violet">PayloadLinter</StatusPill> auto-repaired <strong className="mono">{run.repairs.length}</strong> field{run.repairs.length === 1 ? "" : "s"}
          </summary>
          <ul className="repair-mini">
            {run.repairs.map((repair) => (
              <li key={repair.id}><span className="mono">{repair.path}</span> <span className="dim">{repair.reason}</span></li>
            ))}
          </ul>
        </details>
      ) : null}
      {run.approvals.map((approval) => (
        <div key={approval.approvalId} className={`guardrail guardrail-${approval.status}`} data-testid="guardrail-approval-banner" data-status={approval.status} role="group"
          aria-label="Guardrail approval">
          <div>
            <p>
              <StatusPill tone={approval.riskLevel === "critical" || approval.riskLevel === "high" ? "crimson" : "amber"}>{approval.riskLevel} risk</StatusPill>{" "}
              GuardrailScorer paused <span className="mono">{approval.invocation.toolName}</span> for a JIT capability lease.
            </p>
            <pre className="mono args">{json(approval.invocation.arguments)}</pre>
          </div>
          {approval.status === "pending" ? (
            <div className="guardrail-actions">
              <GatedButton variant="primary" allowed={canApprove} reasonId={reasonId} busy={isPending({ kind: "approveLease", requestId: approval.approvalId })}
                testId="guardrail-approve" onPress={() => onApprove(approval.approvalId)}>Approve &amp; Execute</GatedButton>
              <GatedButton variant="danger" allowed={canApprove} reasonId={reasonId} busy={isPending({ kind: "denyLease", requestId: approval.approvalId })}
                testId="guardrail-deny" onPress={() => onDeny(approval.approvalId)}>Deny</GatedButton>
            </div>
          ) : (
            <StatusPill tone={approval.status === "approved" ? "emerald" : "crimson"} testId="guardrail-status">{approval.status}</StatusPill>
          )}
        </div>
      ))}
      {run.results.map((result) => (
        <p key={result.invocationId} className="tool-result" data-testid="tool-result" data-status={result.status}>
          <StatusPill tone={result.status === "ok" ? "emerald" : "crimson"}>{result.status}</StatusPill>{" "}
          <span className="mono">{run.invocations.find((call) => call.invocationId === result.invocationId)?.toolName ?? "tool"}</span>
        </p>
      ))}
      {run.error ? <p className="error-text" role="alert">{run.error}</p> : null}
      <p className="run-status mono dim" data-testid="run-status">
        run {run.id.slice(0, 8)} · {pending.length ? "awaiting approval" : run.status}
      </p>
    </li>
  );
}

function Inspector({ run }: { run: ConsoleRun | null }) {
  const terminal = run ? selectOutputLines(run, "terminal") : [];
  const browser = run ? selectOutputLines(run, "browser") : [];
  return (
    <aside className="inspector" aria-label="Run inspector">
      <section className="panel slot slot-routing" aria-labelledby="routing-title">
        <h2 id="routing-title">ModelRouter</h2>
        {run?.routing ? (
          <p className="routing" data-testid="routing-badge">
            <StatusPill tone="cyan">{run.routing.provider}</StatusPill> <span className="mono">{run.routing.model}</span>
            {run.routing.nodeId ? <span className="mono dim"> @ {run.routing.nodeId}</span> : null}
            <span className="dim routing-reason">{run.routing.reason}</span>
          </p>
        ) : <p className="dim">Routing appears when a turn starts.</p>}
      </section>
      <section className="panel slot slot-schedule" data-testid="node-schedule-panel" aria-labelledby="schedule-title">
        <h2 id="schedule-title">NodeScheduler candidates</h2>
        {run?.nodeScores.length ? (
          <ol className="scores">
            {run.nodeScores.map((score) => (
              <li key={score.nodeId} className={score.nodeId === run.routing?.nodeId ? "chosen" : undefined}>
                <p><span className="mono">{score.nodeId}</span> <strong className="mono">{score.totalScore.toFixed(1)}</strong></p>
                <ul className="factors">
                  {Object.entries(score.factors).map(([factor, value]) => (
                    <li key={factor}><span>{factor}</span><span className="mono">{value.toFixed(1)}</span></li>
                  ))}
                </ul>
              </li>
            ))}
          </ol>
        ) : <p className="dim">No candidates scored yet.</p>}
      </section>
      <section className="panel slot slot-tools" aria-labelledby="tools-title">
        <h2 id="tools-title">Pinned tools</h2>
        <ul className="tag-row" data-testid="pinned-tools" data-count={run?.pinnedTools.length ?? 0}>
          {(run?.pinnedTools ?? []).map((tool) => (
            <li key={`${tool.nodeId ?? ""}:${tool.name}`} className={`tag mono risk-${tool.riskLevel}`} title={tool.description}>{tool.name}</li>
          ))}
        </ul>
        {run?.toolHits.length ? (
          <ul className="tag-row" data-testid="tool-search-hits" aria-label="tools.search hits">
            {run.toolHits.map((hit) => <li key={`${hit.tool.nodeId ?? ""}:${hit.tool.name}`} className="tag mono">{hit.tool.name} {hit.score.toFixed(2)}</li>)}
          </ul>
        ) : <p className="dim small">tools.search / tools.invoke hits appear here.</p>}
      </section>
      <section className="panel slot slot-output" data-testid="tool-output-panel" aria-labelledby="output-title">
        <h2 id="output-title">Terminal &amp; browser output</h2>
        <pre className="terminal mono" tabIndex={0} aria-label="Tool output">
          {terminal.map((line) => `$ ${line}\n`).join("")}
          {browser.map((line) => `[browser] ${line}\n`).join("")}
          {(run?.results ?? []).map((result) => `${result.invocationId} → ${json(result.status === "ok" ? result.output : { error: result.error })}\n`).join("")}
          {!run || (!terminal.length && !browser.length && !run.results.length) ? "Waiting for device output…" : ""}
        </pre>
      </section>
    </aside>
  );
}

export interface ConsoleViewProps {
  consoleState: ConsoleState;
  sessionTitles: readonly SessionSummary[];
  socketStatus: SocketStatus;
  activeRole: Role | null;
  canRun: boolean;
  canApprove: boolean;
  isPending: (op: PendingOp) => boolean;
  commands: ControlPlaneCommands["console"];
}

export function ConsoleView({
  consoleState, sessionTitles, socketStatus, activeRole, canRun, canApprove, isPending, commands,
}: ConsoleViewProps) {
  const reasonId = useId();
  const inputId = useId();
  const [prompt, setPrompt] = useState("");
  const transcript = useRef<HTMLOListElement>(null);
  const session = selectActiveSession(consoleState);
  const run = session?.run ?? null;
  const streaming = run?.status === "streaming";
  const shown = session ? selectTranscriptMessages(session) : [];

  useLayoutEffect(() => {
    const list = transcript.current;
    if (list) list.scrollTop = list.scrollHeight;
  }, [session]);

  useEffect(() => {
    setPrompt("");
  }, [session?.id]);

  const submit = () => {
    const text = prompt.trim();
    if (!text || !canRun || streaming || !session) return;
    setPrompt("");
    void commands.sendPrompt(text);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      submit();
    }
  };

  return (
    <section className="view" data-testid="view-console" aria-labelledby="console-title">
      <header className="view-head">
        <div>
          <h1 id="console-title">Agent console</h1>
          <p className="dim">Turns stream over the SessionDO Agent WebSocket.</p>
        </div>
        <div className="toolbar">
          <label className="field inline">
            <span className="visually-hidden">Session</span>
            <select data-testid="session-switcher" value={session?.id ?? ""} disabled={!canRun}
              onChange={(event) => commands.switchSession(event.currentTarget.value)}>
              {session ? null : <option value="">No session</option>}
              {consoleState.sessions.map((entry) => (
                <option key={entry.id} value={entry.id}>{sessionTitles.find(({ id }) => id === entry.id)?.title ?? entry.id.slice(0, 8)}</option>
              ))}
            </select>
          </label>
          <GatedButton allowed={canRun} reasonId={reasonId} busy={isPending({ kind: "newSession" })} testId="console-new-session"
            onPress={() => void commands.newSession(`Session ${consoleState.sessions.length + 1}`)}>New session</GatedButton>
          <StatusPill tone={socketStatus === "open" ? "emerald" : socketStatus === "connecting" ? "amber" : "muted"} testId="console-socket-status">
            ws {socketStatus}
          </StatusPill>
        </div>
      </header>
      <PermissionNote id={reasonId} locked={!canRun}
        lockedText={<><strong>{activeRole ?? "anonymous"}</strong>: read-only. Needs <span className="mono">session:run</span>.</>}
        allowedText={<><strong>{activeRole}</strong>: may run turns{canApprove ? " and approve guardrails" : ""}.</>} />
      <div className="console-grid">
        <div className="panel console-main">
          <ol className="transcript" ref={transcript} data-testid="console-transcript" aria-live="polite" aria-relevant="additions text" tabIndex={0}
            aria-label="Transcript">
            {shown.map((message) => <Message key={message.id} message={message} />)}
            {run ? (
              <RunCard
                run={run}
                canApprove={canApprove}
                reasonId={reasonId}
                isPending={isPending}
                onApprove={(approvalId) => void commands.approveGuardrail(approvalId)}
                onDeny={(approvalId) => void commands.denyGuardrail(approvalId)}
              />
            ) : null}
            {!session ? <li className="dim">Create a session to start a turn.</li> : null}
          </ol>
          <form className="composer" onSubmit={(event) => { event.preventDefault(); submit(); }}>
            <ul className="presets" aria-label="Quick prompts">
              {presets.map((preset, index) => (
                <li key={preset}>
                  <button type="button" className="chip" data-testid={`console-preset-${index}`} disabled={!canRun} onClick={() => setPrompt(preset)}>{preset}</button>
                </li>
              ))}
            </ul>
            <label htmlFor={inputId} className="visually-hidden">Prompt</label>
            <div className="composer-row">
              <textarea id={inputId} data-testid="console-input" rows={2} value={prompt} disabled={!canRun || !session}
                placeholder={session ? "Ask the fleet to do something…" : "Create a session first"}
                onChange={(event) => setPrompt(event.currentTarget.value)} onKeyDown={onKeyDown} />
              <GatedButton type="submit" variant="primary" allowed={canRun && Boolean(session) && Boolean(prompt.trim()) && !streaming}
                reasonId={reasonId} busy={isPending({ kind: "runTurn" })} testId="console-send">
                Send
              </GatedButton>
            </div>
          </form>
        </div>
        <Inspector run={run} />
      </div>
    </section>
  );
}
