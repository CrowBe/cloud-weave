import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import {
  BootstrapPayloadSchema, CapabilityLeaseRequestSchema, CapabilityLeaseSchema, DeviceNodeRecordSchema,
  InferenceDeltaSchema, LintRepairEntrySchema, SessionAgentFrameSchema, ToolInvokeResultSchema, TraceSpanSchema,
  TurnResultSchema,
} from "@cloud-weave/protocol";
import type { SessionStreamEvent } from "@cloud-weave/protocol";
import { z } from "zod";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const base = "http://127.0.0.1:8787";
const arch = "arch-hypr-gpu01";
const mac = "macbook-m4-max";
const targets = [arch, mac];
const commandLog = (name: string) => console.log(`$ ${name}`);
const report = (name: string, detail: unknown) => console.log(`${name} ${JSON.stringify(detail)}`);

async function portIsFree() {
  const socket = createServer();
  await new Promise<void>((resolve, reject) => {
    socket.once("error", reject);
    socket.listen(8787, "127.0.0.1", resolve);
  });
  await new Promise<void>((resolve, reject) => socket.close((error) => error ? reject(error) : resolve()));
}

async function fetchApi(path: string, body?: unknown, method?: string, headers?: Record<string, string>) {
  return fetch(base + path, {
    method: method ?? (body === undefined ? "GET" : "POST"),
    headers: { "Content-Type": "application/json", ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(15_000),
  });
}

async function call<T>(path: string, schema: z.ZodType<T>, options: { body?: unknown; status?: number; method?: string } = {}) {
  const response = await fetchApi(path, options.body, options.method);
  const text = await response.text();
  assert.equal(response.status, options.status ?? 200, `${path}: ${response.ok ? "" : text}`);
  return schema.parse(JSON.parse(text));
}

async function waitFor<T>(action: () => Promise<T | undefined>, timeoutMs = 30_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      const result = await action();
      if (result !== undefined) return result;
    } catch (error) {
      lastError = error;
    }
    await delay(125);
  }
  throw new Error("Smoke condition was not reached", { cause: lastError });
}

async function stop(child?: ChildProcess) {
  if (!child?.pid) return;
  const group = -child.pid;
  const closed = child.exitCode !== null || child.signalCode !== null
    ? Promise.resolve()
    : new Promise<void>((resolve) => child.once("exit", () => resolve()));
  const terminate = (signal: NodeJS.Signals) => {
    try {
      process.kill(group, signal);
    } catch (error) {
      if (!z.object({ code: z.literal("ESRCH") }).safeParse(error).success) throw error;
    }
  };
  terminate("SIGTERM");
  const timeout = new AbortController();
  try {
    if (await Promise.race([closed.then(() => false), delay(5000, true, { signal: timeout.signal })])) {
      terminate("SIGKILL");
      await closed;
    }
  } finally {
    timeout.abort();
  }
}

async function run() {
  await portIsFree();
  const directory = await mkdtemp(join(tmpdir(), "cloud-weave-smoke-"));
  const fleetDir = join(directory, "fleet");
  let server: ChildProcess | undefined;
  let fleet: ChildProcess | undefined;
  let socket: WebSocket | undefined;
  try {
    commandLog("pnpm --filter @cloud-weave/control-plane dev:e2e");
    server = spawn("pnpm", ["--filter", "@cloud-weave/control-plane", "dev:e2e"], {
      cwd: root,
      env: { ...process.env, CLOUD_WEAVE_TEST_STATE_DIR: join(directory, "workerd") },
      detached: true,
      stdio: "inherit",
    });
    await waitFor(() => call("/api/health", z.object({ status: z.literal("ok") })));
    const seed = await call("/api/seed", BootstrapPayloadSchema, { body: { nowMs: 1_700_000_000_000 } });
    assert.deepEqual(seed.fleet.nodes.map(({ id, status }) => [id, status]), targets.map((id) => [id, "offline"]));
    assert.equal(seed.console.sessions[0]?.messages.length, 1);
    assert.equal((await fetchApi("/")).status, 200);
    report("POST /api/seed", { capabilities: seed.capabilities, offlineNodes: targets, demoSessions: seed.console.sessions.length });

    commandLog(`node apps/harness-node/dist/cli.js mock-fleet --control-plane ${base} --config-dir ${fleetDir}`);
    fleet = spawn(process.execPath, ["apps/harness-node/dist/cli.js", "mock-fleet", "--control-plane", base, "--config-dir", fleetDir],
      { cwd: root, detached: true, stdio: "inherit" });
    const nodes = await waitFor(async () => {
      const devices = await call("/api/fleet/nodes", z.array(DeviceNodeRecordSchema));
      return targets.every((id) => devices.some((node) => node.id === id && node.status === "online" && node.publicKey && node.hardware))
        ? devices
        : undefined;
    });
    report("GET /api/fleet/nodes", nodes.map(({ id, status, hardware }) => ({ id, status, gpu: hardware?.gpus[0]?.gpuName })));

    const { id } = await call("/api/sessions", z.object({ id: z.uuid() }), { body: { title: "Live Workerd smoke" }, status: 201 });
    const observed: SessionStreamEvent[] = [];
    let receivedSnapshot = false;
    socket = new WebSocket(`ws://127.0.0.1:8787/agents/session-do/${id}`);
    socket.addEventListener("message", (message: MessageEvent<string>) => {
      if (typeof message.data !== "string") return;
      const event = SessionAgentFrameSchema.safeParse(JSON.parse(message.data));
      if (event.data?.type === "session_snapshot") receivedSnapshot = event.data.session.id === id;
      if (event.data?.type === "session_event") observed.push(event.data.event);
    });
    await waitFor(async () => receivedSnapshot ? true : undefined, 10_000);
    const started = await call(`/api/sessions/${id}/turns`, TurnResultSchema, { body: { prompt: "Write the Cloud Weave demo file using fs.write." } });
    const approval = started.events.find((event) => event.type === "guardrail_approval_required");
    const scheduled = started.events.find((event) => event.type === "node_schedule");
    assert.equal(started.status, "paused");
    assert.equal(approval?.riskLevel, "high");
    assert.equal(approval?.invocation.toolName, "fs.write");
    assert.deepEqual(scheduled?.scores.map(({ nodeId }) => nodeId), targets);
    assert.equal(started.events.filter(({ type }) => type === "lint_repair").length, 3);
    assert.ok(approval);
    assert.ok(started.runId);
    const denied = await fetchApi(`/api/fleet/leases/${approval.approvalId}/approve`, {}, "POST", { "X-Cloud-Weave-Role": "viewer" });
    assert.equal(denied.status, 403);
    report("POST /api/sessions/:id/turns", { status: started.status, rbac: denied.status, events: started.events.map(({ type }) => type) });

    const minted = await call(`/api/fleet/leases/${approval.approvalId}/approve`, CapabilityLeaseSchema, { body: {}, status: 201 });
    assert.equal(minted.deviceId, arch);
    assert.ok(minted.token);
    await waitFor(async () => observed.some((event) => event.type === "done") ? true : undefined, 15_000);
    const resumed = await call(`/api/sessions/${id}/resume`, TurnResultSchema, { body: { approvalId: approval.approvalId } });
    assert.equal(resumed.status, "done");
    assert.ok(observed.some((event) => event.type === "tool_result" && event.result.status === "ok"));
    assert.ok(observed.some((event) => event.type === "guardrail_approval_resolved" && event.approved));
    assert.equal(await readFile(join(fleetDir, minted.deviceId, "files", "cloud-weave-demo.txt"), "utf8"), "Cloud Weave verified");
    report("Approval auto-resume and Agent WebSocket", {
      status: resumed.status,
      leaseScopes: minted.scopes,
      file: "cloud-weave-demo.txt",
      events: observed.map(({ type }) => type),
    });

    const invoke = `/api/fleet/nodes/${arch}/tools/invoke`;
    const request = { invocationId: "smoke-read", toolName: "fs.read", arguments: { path: "cloud-weave-demo.txt" } };
    const read = await call(invoke, ToolInvokeResultSchema, { body: { leaseJwt: minted.token, request } });
    assert.deepEqual(read, { invocationId: request.invocationId, status: "ok", output: { content: "Cloud Weave verified", bytesRead: 20 } });
    const revoked = await call(`/api/fleet/leases/${minted.id}/revoke`, CapabilityLeaseSchema, { body: {} });
    assert.equal(revoked.status, "revoked");
    const reused = await fetchApi(invoke, { leaseJwt: minted.token, request });
    assert.equal(reused.status, 403);
    report("Direct device tool read and revoke", { result: read, reuseStatus: reused.status });

    const inferenceRequest = await call("/api/fleet/leases/request", CapabilityLeaseRequestSchema, {
      status: 201,
      body: { deviceId: mac, scopes: ["device:inference"], durationMs: 60_000 },
    });
    const inferenceLease = await call(`/api/fleet/leases/${inferenceRequest.id}/approve`, CapabilityLeaseSchema, { body: {}, status: 201 });
    assert.ok(inferenceLease.token);
    const model = nodes.find(({ id }) => id === mac)?.hardware?.localModels[0];
    assert.ok(model);
    const response = await fetchApi(`/api/fleet/nodes/${mac}/inference`, {
      leaseJwt: inferenceLease.token,
      model,
      messages: [{ role: "user", content: "Smoke test" }],
    });
    assert.equal(response.status, 200);
    const deltas = (await response.text()).trim().split("\n").map((line) => InferenceDeltaSchema.parse(JSON.parse(line)));
    assert.deepEqual(deltas.map(({ type }) => type), ["thought", "text", "text", "usage", "done"]);
    report("Device inference", { node: mac, deltas: deltas.map(({ type }) => type) });

    const spans = await call(`/api/traces?traceId=${started.runId}`, z.array(TraceSpanSchema));
    assert.ok(spans.some((span) => span.name === "device.invoke" && span.status === "ok"));
    const repairs = await call(`/api/traces/repairs?traceId=${started.runId}`, z.array(LintRepairEntrySchema));
    assert.equal(repairs.length, 3);
    report("GET /api/traces and /api/traces/repairs", {
      spans: spans.map(({ name }) => name),
      repairs: repairs.map(({ repair }) => repair.path),
    });

    socket.close();
    socket = undefined;
    await stop(fleet);
    fleet = undefined;
    await waitFor(async () => {
      const fleetNodes = await call("/api/fleet/nodes", z.array(DeviceNodeRecordSchema));
      return fleetNodes.every(({ status }) => status === "offline") ? true : undefined;
    });
    report("Fleet shutdown", { offlineNodes: targets });
  } finally {
    socket?.close();
    try {
      await Promise.all([stop(fleet), stop(server)]);
      await waitFor(async () => { await portIsFree(); return true; }, 10_000);
      console.log("Port 8787 is free.");
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }
}

await run();
