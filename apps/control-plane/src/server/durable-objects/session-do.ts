import { Agent } from "agents";
import type { Connection, ConnectionContext, WSMessage } from "agents";
import {
  applyConsoleStreamEvent, createConsoleRun, outputChannelForTool, readNdjson, RoutingDecisionSchema,
  scopeForDeviceTool, SessionAgentFrameSchema, SessionClientCommandSchema, SessionMessageSchema,
  SessionStreamEventSchema, ToolChannelEventSchema, ToolDescriptorSchema, ToolInvokeRequestSchema,
  ToolRiskLevelSchema, TurnInputSchema,
} from "@cloud-weave/protocol";
import type {
  ConsoleRun, ConsoleSession, DeviceGrantScope, InferenceDelta, SessionAgentFrame, SessionMessage,
  SessionStreamEvent, ToolDescriptor, ToolInvokeRequest, ToolInvokeResult, TraceSpan, TurnInput, TurnResult,
} from "@cloud-weave/protocol";
import { z } from "zod";
import { DecisionEngine, META_TOOLS } from "../decision/engine.js";
import { UnifiedInferenceProvider } from "../inference/unified-provider.js";
import { ApiError } from "../storage.js";
import { resolveRuntimeMode, workspace } from "../void-bindings.js";
import type { ControlPlaneEnv } from "../void-bindings.js";
import { applyMigrations } from "./migrations.js";

const sessionMigrations = [{
  version: 1,
  sql: `
    CREATE TABLE IF NOT EXISTS session_messages (id TEXT PRIMARY KEY, data TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS session_events (run_id TEXT NOT NULL, data TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS events_by_run ON session_events (run_id);
    CREATE TABLE IF NOT EXISTS tool_history (id TEXT PRIMARY KEY, data TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS turn_checkpoint (id INTEGER PRIMARY KEY CHECK(id = 1), data TEXT NOT NULL);
  `,
}];

export interface SessionAgentState {
  sessionId: string | null;
  status: "idle" | "running" | "paused" | "done" | "error";
  run: ConsoleRun | null;
}

const callSchema = z.object({ id: z.string(), name: z.string(), arguments: z.unknown() });
const checkpointSchema = z.object({
  runId: z.string(),
  actorId: z.string(),
  decision: RoutingDecisionSchema,
  startedAtMs: z.number().int().nonnegative().default(0),
  toolNodeId: z.string().optional(),
  tools: z.array(ToolDescriptorSchema),
  pinned: z.array(ToolDescriptorSchema),
  calls: z.array(callSchema),
  round: z.number().int().nonnegative(),
  pending: z.object({
    id: z.string(),
    tool: ToolDescriptorSchema,
    invocation: ToolInvokeRequestSchema,
    risk: ToolRiskLevelSchema,
    kind: z.enum(["tool", "inference"]).default("tool"),
  }).optional(),
});
type Checkpoint = z.infer<typeof checkpointSchema>;

export class SessionDO extends Agent<ControlPlaneEnv, SessionAgentState> {
  override initialState: SessionAgentState = { sessionId: null, status: "idle", run: null };
  private running = false;
  private resuming?: { actorId: string; id: string; task: Promise<TurnResult> };

  constructor(ctx: DurableObjectState, env: ControlPlaneEnv) {
    super(ctx, env);
    applyMigrations(ctx.storage.sql, sessionMigrations, (apply) => ctx.storage.transactionSync(apply));
  }

  override shouldConnectionBeReadonly(): boolean {
    return true;
  }

  override onConnect(connection: Connection, _context: ConnectionContext) {
    this.sync(connection);
  }

  override onMessage(connection: Connection, message: WSMessage) {
    if (SessionClientCommandSchema.safeParse(message).success) this.sync(connection);
  }

  private sync(connection: Connection) {
    const frame: SessionAgentFrame = SessionAgentFrameSchema.parse({
      type: "session_snapshot",
      session: this.snapshot(this.state.sessionId ?? this.name),
    });
    connection.send(JSON.stringify(frame));
  }

  private messages(): SessionMessage[] {
    return this.sql<{ data: string }>`SELECT data FROM session_messages ORDER BY rowid`
      .map(({ data }) => SessionMessageSchema.parse(JSON.parse(data)));
  }

  snapshot(sessionId: string): ConsoleSession {
    return { id: sessionId, messages: this.messages(), run: this.state.run };
  }

  seedDemo(sessionId: string, nowMs: number, reset = false) {
    if (!resolveRuntimeMode(this.env).testSeed) return;
    if (reset) {
      this.sql`DELETE FROM session_messages`;
      this.sql`DELETE FROM session_events`;
      this.sql`DELETE FROM tool_history`;
      this.sql`DELETE FROM turn_checkpoint`;
      this.setState({ sessionId, status: "idle", run: null });
    }
    if (this.messages().length) return;
    this.appendMessage({
      id: "demo-welcome",
      role: "assistant",
      content: "Cloud Weave demo session is ready.",
      createdAtMs: nowMs,
    });
    this.setState({ ...this.state, sessionId });
  }

  private appendMessage(message: SessionMessage) {
    const data = JSON.stringify(message);
    this.sql`INSERT OR IGNORE INTO session_messages VALUES (${message.id}, ${data})`;
  }

  private save(checkpoint: Checkpoint) {
    const data = JSON.stringify(checkpoint);
    this.sql`INSERT OR REPLACE INTO turn_checkpoint VALUES (1, ${data})`;
  }

  private checkpoint(): Checkpoint | null {
    const [row] = this.sql<{ data: string }>`SELECT data FROM turn_checkpoint WHERE id = 1`;
    return row ? checkpointSchema.parse(JSON.parse(row.data)) : null;
  }

  private emit(event: SessionStreamEvent) {
    const { sessionId, run } = this.state;
    if (!sessionId || !run) return;
    const data = JSON.stringify(event);
    this.sql`INSERT INTO session_events VALUES (${run.id}, ${data})`;
    const nextRun = run.status === "streaming" ? applyConsoleStreamEvent(run, event) : run;
    this.setState({ ...this.state, run: nextRun });
    const frame: SessionAgentFrame = SessionAgentFrameSchema.parse({
      type: "session_event",
      runId: run.id,
      event,
    });
    this.broadcast(JSON.stringify(frame));
  }

  private result(): TurnResult {
    const runId = this.state.run?.id;
    const events = this.sql<{ data: string }>`SELECT data FROM session_events WHERE run_id = ${runId ?? ""} ORDER BY rowid`
      .map(({ data }) => SessionStreamEventSchema.parse(JSON.parse(data)));
    return { runId, status: this.state.status, events };
  }

  private span(name: string, started: number, fields: Partial<TraceSpan> = {}) {
    const endTimeMs = Math.max(started, Date.now());
    const traceId = this.state.run?.id ?? crypto.randomUUID();
    return workspace(this.env).ingestSpan({
      traceId,
      spanId: name === "session.turn" ? traceId : crypto.randomUUID(),
      parentSpanId: name === "session.turn" ? null : traceId,
      name,
      service: "control-plane",
      kind: "internal",
      status: "ok",
      startTimeMs: started,
      endTimeMs,
      durationMs: endTimeMs - started,
      attributes: { sessionId: this.state.sessionId },
      lintRepairs: [],
      ...fields,
    });
  }

  private failure(error: unknown) {
    this.emit({ type: "error", message: error instanceof Error ? error.message : "Session turn failed" });
    this.setState({ ...this.state, status: "error" });
  }

  async runTurn(sessionId: string, actorId: string, input: TurnInput): Promise<TurnResult> {
    if (this.running || this.state.status === "paused") throw new ApiError(409, "Session already has an active turn");
    if (this.state.status === "running") this.failure(new Error("Interrupted session turn"));
    const parsed = TurnInputSchema.parse(input);
    this.running = true;
    const runId = crypto.randomUUID();
    const started = Date.now();
    const message: SessionMessage = { id: crypto.randomUUID(), role: "user", content: parsed.prompt, createdAtMs: started };
    try {
      this.sql`DELETE FROM turn_checkpoint`;
      this.appendMessage(message);
      this.setState({ sessionId, status: "running", run: createConsoleRun(runId) });
      await this.begin(actorId, runId, parsed, started);
    } catch (error) {
      this.failure(error);
      await this.span("session.turn", started, { status: "error" });
    } finally {
      this.running = false;
    }
    return this.result();
  }

  private async begin(actorId: string, runId: string, input: TurnInput, started: number) {
    const store = workspace(this.env);
    const [policy, nodes, providers, toolHits, traces] = await Promise.all([
      store.getRoutingPolicy(),
      store.listDevices(),
      store.listProviders(),
      store.searchTools(input.prompt, 100),
      store.queryTraces({ query: "device.invoke" }),
    ]);
    const engine = DecisionEngine.fromEnv(this.env, policy);
    const plan = await engine.planTurn({
      prompt: input.prompt,
      nodes,
      providers,
      toolHits,
      traces,
      provider: input.provider,
      model: input.model,
      preferredOs: input.preferredOs,
    });
    this.emit({ type: "routing_badge", decision: plan.decision });
    this.emit({ type: "node_schedule", scores: plan.nodeScores });
    this.emit({ type: "pinned_tools", tools: plan.pinnedTools });
    await this.span("session.route", started, {
      provider: plan.decision.provider,
      model: plan.decision.model,
      nodeId: plan.nodeId,
    });
    const checkpoint: Checkpoint = {
      runId,
      actorId,
      decision: plan.decision,
      startedAtMs: started,
      toolNodeId: plan.nodeId,
      pinned: plan.pinnedTools,
      tools: plan.eligibleTools,
      calls: [],
      round: 0,
    };
    await this.infer(checkpoint, engine);
  }

  private async infer(checkpoint: Checkpoint, engine: DecisionEngine) {
    const started = Date.now();
    const { decision, actorId, round, pinned } = checkpoint;
    const provider = new UnifiedInferenceProvider(this.env);
    const mock = resolveRuntimeMode(this.env).mockInference;
    const leaseJwt = decision.nodeId && !mock
      ? (await workspace(this.env).findActiveLease(actorId, decision.nodeId, "device:inference"))?.token
      : undefined;
    if (decision.nodeId && !leaseJwt && !mock) {
      const invocation: ToolInvokeRequest = {
        invocationId: `${checkpoint.runId}:inference:${round}`,
        toolName: "inference.run",
        arguments: { model: decision.model },
      };
      return this.pause(
        checkpoint,
        {
          nodeId: decision.nodeId,
          name: invocation.toolName,
          source: "device",
          inputSchema: true,
          description: "Run inference on the selected node",
          riskLevel: "medium",
        },
        invocation,
        "device:inference",
        "medium",
        false,
        "inference",
        started,
      );
    }
    const messages = await engine.prepareMessages(this.messages());
    let tokensIn: number | undefined;
    let tokensOut: number | undefined;
    for await (const event of provider.stream({
      decision,
      leaseJwt,
      messages,
      tools: [...pinned, ...META_TOOLS],
      followUp: round > 0,
    })) {
      this.ingestDelta(checkpoint, event);
      if (event.type === "usage") ({ tokensIn, tokensOut } = event);
    }
    await this.span("session.inference", started, {
      provider: decision.provider,
      model: decision.model,
      nodeId: decision.nodeId,
      tokensIn,
      tokensOut,
    });
    this.save(checkpoint);
    await this.executeCalls(checkpoint, engine);
  }

  private ingestDelta(checkpoint: Checkpoint, event: InferenceDelta) {
    if (event.type === "thought") this.emit({ type: "thought_delta", delta: event.delta });
    else if (event.type === "text") this.emit({ type: "text_delta", delta: event.delta });
    else if (event.type === "tool_call" && checkpoint.calls.length < 8) {
      checkpoint.calls.push({ ...event, id: `${checkpoint.runId}:${checkpoint.round}:${checkpoint.calls.length}` });
    }
  }

  private async executeCalls(checkpoint: Checkpoint, engine: DecisionEngine) {
    const store = workspace(this.env);
    const hadCalls = checkpoint.calls.length > 0;
    for (;;) {
      const input = checkpoint.calls.shift();
      if (!input) break;
      const started = Date.now();
      try {
        const evaluated = await engine.evaluateToolCall({
          call: input,
          candidateTools: checkpoint.tools,
          preferredNodeId: checkpoint.toolNodeId,
        });
        if (evaluated.kind === "meta_search") {
          const nodes = await store.listDevices();
          const results = (await store.searchTools(evaluated.query, 24))
            .filter(({ tool }) => !tool.nodeId || nodes.some((node) => node.status === "online" && node.id === tool.nodeId))
            .slice(0, 12);
          const known = new Set(checkpoint.tools.map((tool) => `${tool.nodeId ?? ""}:${tool.name}`));
          checkpoint.tools.push(...results.map(({ tool }) => tool).filter((tool) => !known.has(`${tool.nodeId ?? ""}:${tool.name}`)));
          this.emit({ type: "tool_search", results });
          this.appendMessage({
            id: evaluated.request.invocationId,
            role: "tool",
            content: JSON.stringify(results),
            createdAtMs: Date.now(),
          });
          this.save(checkpoint);
          continue;
        }
        for (const repair of evaluated.repairs) this.emit({ type: "lint_repair", repair });
        await this.span("session.lint", started, {
          lintRepairs: evaluated.repairs,
          attributes: { tool: evaluated.tool.name },
        });
        if (evaluated.kind === "external") {
          this.emit({ type: "tool_invoke", request: evaluated.request });
          const output = await store.invokeExternalTool(evaluated.request, evaluated.requiresApproval);
          this.recordTool({ invocationId: evaluated.request.invocationId, status: "ok", output });
          await this.span("mcp.invoke", started, { attributes: { tool: evaluated.tool.name } });
          this.save(checkpoint);
          continue;
        }
        const lease = evaluated.forceApproval
          ? null
          : await store.findActiveLease(checkpoint.actorId, evaluated.nodeId, evaluated.scope);
        if (!lease?.token) {
          return this.pause(
            checkpoint,
            evaluated.tool,
            evaluated.request,
            evaluated.scope,
            evaluated.riskLevel,
            evaluated.requiresApproval,
            "tool",
            started,
          );
        }
        await this.dispatch(evaluated.nodeId, evaluated.request, lease.token);
      } catch (error) {
        this.recordTool({
          invocationId: input.id,
          status: "error",
          error: error instanceof Error ? error.message : "Tool call failed",
        });
      }
      this.save(checkpoint);
    }
    if (hadCalls && checkpoint.round < 2 && !resolveRuntimeMode(this.env).mockInference) {
      checkpoint.round++;
      await this.infer(checkpoint, engine);
      return;
    }
    await this.complete(checkpoint.startedAtMs);
  }

  private async pause(
    checkpoint: Checkpoint,
    tool: ToolDescriptor,
    invocation: ToolInvokeRequest,
    scope: DeviceGrantScope,
    risk: ToolDescriptor["riskLevel"],
    guardrail: boolean,
    kind: "tool" | "inference",
    started: number,
  ) {
    if (!tool.nodeId) throw new Error("Tool does not have a registered device");
    const approval = await workspace(this.env).requestLease({
      deviceId: tool.nodeId,
      requestedBy: checkpoint.actorId,
      scopes: [scope],
      durationMs: 300_000,
      reason: `${guardrail ? "Guardrail" : "Capability access"}: ${tool.name} (${risk})`,
    }, this.state.sessionId ?? undefined);
    checkpoint.pending = { id: approval.id, tool, invocation, risk, kind };
    this.save(checkpoint);
    await this.span("session.guardrail", started, {
      nodeId: tool.nodeId,
      attributes: { approvalId: approval.id, risk },
    });
    this.setState({ ...this.state, status: "paused" });
    this.emit({ type: "guardrail_approval_required", approvalId: approval.id, invocation, riskLevel: risk });
  }

  private recordTool(result: ToolInvokeResult) {
    const data = JSON.stringify(result);
    this.sql`INSERT OR REPLACE INTO tool_history VALUES (${result.invocationId}, ${data})`;
    this.appendMessage({
      id: result.invocationId,
      role: "tool",
      content: data.slice(0, 16_000),
      createdAtMs: Date.now(),
    });
    this.emit({ type: "tool_result", result });
  }

  private async dispatch(nodeId: string, request: ToolInvokeRequest, token: string) {
    const started = Date.now();
    this.emit({ type: "tool_invoke", request });
    try {
      const stream = await this.env.DEVICE_NODE_DO.getByName(nodeId).streamTool(token, request);
      const outputType = outputChannelForTool(request.toolName) === "browser"
        ? "browser_output_chunk"
        : "terminal_output_chunk";
      let result: ToolInvokeResult | undefined;
      for await (const event of readNdjson(stream, ToolChannelEventSchema)) {
        if (event.type === "chunk") this.emit({ type: outputType, chunk: event.delta });
        else result = event.result;
      }
      if (!result) throw new Error("Device did not return a tool result");
      this.recordTool(result);
      await this.span("device.invoke", started, {
        nodeId,
        status: result.status === "ok" ? "ok" : "error",
        attributes: { tool: request.toolName },
      });
    } catch (error) {
      this.recordTool({
        invocationId: request.invocationId,
        status: "error",
        error: error instanceof Error ? error.message : "Device invocation failed",
      });
      await this.span("device.invoke", started, {
        nodeId,
        status: "error",
        attributes: { tool: request.toolName },
      });
    }
  }

  private async complete(startedAtMs: number) {
    const { run } = this.state;
    await this.span("session.turn", startedAtMs || Date.now(), {
      provider: run?.routing?.provider,
      model: run?.routing?.model,
      nodeId: run?.routing?.nodeId,
    });
    if (run?.text) {
      this.appendMessage({
        id: `${run.id}:assistant`,
        role: "assistant",
        content: run.text,
        createdAtMs: Date.now(),
      });
    }
    this.emit({ type: "done" });
    this.setState({ ...this.state, status: "done" });
    this.sql`DELETE FROM turn_checkpoint`;
  }

  async resume(actorId: string, approvalId?: string): Promise<TurnResult> {
    if (this.resuming && this.resuming.actorId === actorId && (approvalId === undefined || approvalId === this.resuming.id)) {
      return this.resuming.task;
    }
    if (this.running) throw new ApiError(409, "Session is already running");
    if (this.state.status === "done") return this.result();
    const checkpoint = this.checkpoint();
    const pending = checkpoint?.pending;
    if (
      !checkpoint ||
      !pending ||
      this.state.status !== "paused" ||
      checkpoint.actorId !== actorId ||
      (approvalId !== undefined && pending.id !== approvalId)
    ) throw new ApiError(404, "Paused approval not found");
    this.running = true;
    const task = this.continueTurn(checkpoint, pending);
    this.resuming = { actorId, id: pending.id, task };
    try {
      return await task;
    } finally {
      this.resuming = undefined;
      this.running = false;
    }
  }

  private async continueTurn(checkpoint: Checkpoint, pending: NonNullable<Checkpoint["pending"]>): Promise<TurnResult> {
    try {
      const store = workspace(this.env);
      const entry = await store.getRequest(pending.id);
      if (!entry || entry.status === "pending") return this.result();
      const nodeId = pending.tool.nodeId;
      const scope = pending.kind === "inference" ? "device:inference" : scopeForDeviceTool(pending.tool.name);
      if (!scope) throw new Error(`Unknown device tool scope: ${pending.tool.name}`);
      const lease = nodeId && entry.status === "approved"
        ? await store.findActiveLease(checkpoint.actorId, nodeId, scope, pending.id)
        : null;
      this.setState({ ...this.state, status: "running" });
      const approved = Boolean(nodeId && lease?.token);
      this.emit({ type: "guardrail_approval_resolved", approvalId: pending.id, approved });
      checkpoint.pending = undefined;
      this.save(checkpoint);
      const engine = DecisionEngine.fromEnv(this.env, await store.getRoutingPolicy());
      if (pending.kind === "inference") {
        if (!approved) throw new Error("Inference capability approval denied or expired");
        await this.infer(checkpoint, engine);
        return this.result();
      }
      if (nodeId && lease?.token) await this.dispatch(nodeId, pending.invocation, lease.token);
      else this.recordTool({ invocationId: pending.invocation.invocationId, status: "error", error: "Capability approval denied or expired" });
      if (checkpoint.calls.length) await this.executeCalls(checkpoint, engine);
      else if (checkpoint.round < 2 && !resolveRuntimeMode(this.env).mockInference) {
        checkpoint.round++;
        await this.infer(checkpoint, engine);
      } else await this.complete(checkpoint.startedAtMs);
      return this.result();
    } catch (error) {
      this.failure(error);
      await this.span("session.turn", checkpoint.startedAtMs || Date.now(), { status: "error" });
      return this.result();
    }
  }
}
