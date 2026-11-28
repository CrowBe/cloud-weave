#!/usr/bin/env node
// Live WebSocket / Durable Object and harness CLI assertions against a launched run. Writes a transcript of
// every request with its observed result.
// Usage: node .claude/skills/verify/scripts/live-check.mjs --run-id <id> [--suite do-ws|harness-cli|all]
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  api, args, fleetNodeIds, groupAlive, harnessCli, importProtocol, main, readRun, repoRoot, signalGroup, waitFor, writeRun,
} from "./lib.mjs";

const [arch, mac] = fleetNodeIds;

function transcript(path) {
  return async (label, detail) => {
    const line = `${new Date().toISOString()} ${label} ${JSON.stringify(detail)}\n`;
    process.stdout.write(line);
    await appendFile(path, line);
  };
}

async function doWs(run, log, protocol) {
  const base = run.baseUrl;
  const wsBase = base.replace(/^http/, "ws");

  // WorkspaceDO: SQLite-backed devices, IAM, and the vault-backed provider list.
  const nodes = await api(base, "/api/fleet/nodes");
  for (const id of fleetNodeIds) assert.ok(nodes.json.some((node) => node.id === id && node.status === "online"), `${id} online`);
  await log("WorkspaceDO GET /api/fleet/nodes", nodes.json.map(({ id, status, publicKey }) => ({ id, status, publicKeyChars: publicKey?.length })));
  const viewerSeed = await api(base, "/api/seed", { body: {}, headers: { "X-Cloud-Weave-Role": "viewer" } });
  assert.equal(viewerSeed.status, 403);
  await log("WorkspaceDO IAM: viewer POST /api/seed", { status: viewerSeed.status });

  // DeviceNodeDO: Hibernatable WS with Ed25519 challenge-response. A forged signature must be rejected.
  const forged = await new Promise((resolve, reject) => {
    const socket = new WebSocket(`${wsBase}/ws/node/${arch}`);
    const assembler = new protocol.FrameReassembler();
    const seen = [];
    const timer = setTimeout(() => { socket.close(); reject(new Error("forged handshake timed out")); }, 15_000);
    const send = async (frame) => { for (const chunk of await protocol.encodeChunkedFrames(frame)) socket.send(JSON.stringify(chunk)); };
    socket.addEventListener("open", () => void send({ type: "hello", deviceId: arch, version: "verify-skill" }).catch(reject));
    socket.addEventListener("message", async (message) => {
      const frame = await assembler.push(JSON.parse(String(message.data)));
      if (!frame) return;
      seen.push(frame.type);
      if (frame.type === "auth_challenge") {
        const wrongKey = await protocol.generateEd25519KeyPair();
        const signature = await protocol.signBytes(wrongKey.privateKey, new TextEncoder().encode(frame.nonce));
        await send({ type: "auth_response", deviceId: arch, signature: Buffer.from(signature).toString("base64url") });
      }
    });
    socket.addEventListener("close", (event) => { clearTimeout(timer); resolve({ code: event.code, reason: event.reason, seen }); });
  });
  assert.deepEqual(forged.seen, ["auth_challenge"]);
  assert.equal(forged.code, 1008);
  await log("DeviceNodeDO forged Ed25519 auth_response", forged);
  const stillOnline = await api(base, `/api/fleet/nodes/${arch}`);
  assert.equal(stillOnline.json.status, "online");
  await log("DeviceNodeDO real node unaffected", { id: arch, status: stillOnline.json.status });

  // SessionDO: Agent WebSocket streaming, PayloadLinter repairs, GuardrailScorer pause and auto-resume.
  await api(base, "/api/fleet/leases/revoke-all", { body: {} });
  const created = await api(base, "/api/sessions", { body: { title: `verify ${run.runId}` } });
  assert.equal(created.status, 201);
  const sessionId = created.json.id;
  const events = [];
  let snapshot = false;
  const socket = new WebSocket(`${wsBase}/agents/session-do/${sessionId}`);
  socket.addEventListener("message", (message) => {
    if (typeof message.data !== "string") return;
    const data = JSON.parse(message.data);
    if (data.type === "session_snapshot") snapshot = data.session?.id === sessionId;
    if (data.type === "session_event") events.push(data.event);
  });
  try {
    await waitFor("SessionDO session_snapshot", async () => snapshot ? true : undefined, 10_000);
    await log("SessionDO Agent WebSocket open", { url: `/agents/session-do/${sessionId}`, snapshot });
    const turn = await api(base, `/api/sessions/${sessionId}/turns`, { body: { prompt: "Write the Cloud Weave demo file using fs.write." } });
    assert.equal(turn.status, 200);
    const approval = turn.json.events.find((event) => event.type === "guardrail_approval_required");
    const repairs = turn.json.events.filter((event) => event.type === "lint_repair");
    assert.equal(turn.json.status, "paused");
    assert.equal(approval?.riskLevel, "high");
    assert.equal(approval?.invocation.toolName, "fs.write");
    assert.equal(repairs.length, 3);
    await log("SessionDO turn paused by GuardrailScorer", {
      status: turn.json.status, risk: approval.riskLevel, tool: approval.invocation.toolName,
      repairs: repairs.map((event) => event.repair?.path ?? event.path), events: turn.json.events.map(({ type }) => type),
    });
    const viewer = await api(base, `/api/fleet/leases/${approval.approvalId}/approve`, { body: {}, headers: { "X-Cloud-Weave-Role": "viewer" } });
    assert.equal(viewer.status, 403);
    await log("IAM viewer approve", { status: viewer.status });
    const minted = await api(base, `/api/fleet/leases/${approval.approvalId}/approve`, { body: {} });
    assert.equal(minted.status, 201);
    assert.equal(minted.json.deviceId, arch);
    await waitFor("auto-resume done event on the Agent WebSocket", async () => events.some((event) => event.type === "done") ? true : undefined, 20_000);
    assert.ok(events.some((event) => event.type === "tool_result" && event.result.status === "ok"));
    assert.ok(events.some((event) => event.type === "guardrail_approval_resolved" && event.approved));
    const file = join(run.fleetDir, arch, "files", "cloud-weave-demo.txt");
    assert.equal(await readFile(file, "utf8"), "Cloud Weave verified");
    await log("SessionDO auto-resume streamed over WebSocket", { streamed: events.map(({ type }) => type), nodeFile: file, content: "Cloud Weave verified" });

    // Lease JWT enforcement on the device, then 403 after revocation.
    const invoke = `/api/fleet/nodes/${arch}/tools/invoke`;
    const request = { invocationId: `verify-read-${run.runId}`, toolName: "fs.read", arguments: { path: "cloud-weave-demo.txt" } };
    const read = await api(base, invoke, { body: { leaseJwt: minted.json.token, request } });
    assert.equal(read.status, 200);
    assert.equal(read.json.output?.content, "Cloud Weave verified");
    await log("DeviceNodeDO fs.read with lease JWT", { status: read.status, result: read.json });
    const revoked = await api(base, `/api/fleet/leases/${minted.json.id}/revoke`, { body: {} });
    assert.equal(revoked.json.status, "revoked");
    const reused = await api(base, invoke, { body: { leaseJwt: minted.json.token, request } });
    assert.equal(reused.status, 403);
    await log("DeviceNodeDO revoked lease reuse", { status: reused.status, error: reused.json?.error });

    const spans = await api(base, `/api/traces?traceId=${turn.json.runId}`);
    assert.ok(spans.json.some((span) => span.name === "device.invoke" && span.status === "ok"));
    const traceRepairs = await api(base, `/api/traces/repairs?traceId=${turn.json.runId}`);
    assert.equal(traceRepairs.json.length, 3);
    await log("WorkspaceDO traces", { spans: [...new Set(spans.json.map(({ name }) => name))], repairs: traceRepairs.json.map((entry) => entry.repair?.path ?? entry.path) });
  } finally {
    socket.close();
  }
}

function cli(cliArgs, env = {}) {
  const result = spawnSync(process.execPath, [harnessCli, ...cliArgs], { cwd: repoRoot, encoding: "utf8", env: { ...process.env, ...env }, timeout: 60_000 });
  return { command: `node apps/harness-node/dist/cli.js ${cliArgs.join(" ")}`, exit: result.status, stdout: result.stdout.trim(), stderr: result.stderr.trim() };
}

async function harness(run, log) {
  const base = run.baseUrl;
  // Each invocation enrolls a new node: a node id stays bound to its first Ed25519 key (re-login with a new key is 409).
  const nodeId = `verify-cli-${run.runId}-${Date.now().toString(36)}`.toLowerCase().replace(/[^a-z0-9_-]/g, "-").slice(0, 100);
  const configDir = join(run.stateDir, nodeId);
  await mkdir(configDir, { recursive: true });

  const help = cli(["--help"]);
  assert.equal(help.exit, 0);
  await log("harness --help", help);
  // `harness login` registers a real (non-mock) node; local dev accepts it without a Cloudflare Access token.
  const login = cli(["login", "--control-plane", base, "--node-id", nodeId, "--name", "Verify CLI node", "--config-dir", configDir]);
  assert.equal(login.exit, 0, login.stdout);
  assert.match(login.stdout, new RegExp(`Registered ${nodeId}`));
  await log("harness login", login);

  const upLog = join(run.stateDir, "logs/harness-up.log");
  const out = await import("node:fs").then(({ openSync }) => openSync(upLog, "a"));
  const up = spawn(process.execPath, [harnessCli, "up", "--control-plane", base, "--config-dir", configDir, "--mock"],
    { cwd: repoRoot, detached: true, stdio: ["ignore", out, out] });
  up.unref();
  run.processes.push({ name: "harness-up", pid: up.pid, pgid: up.pid, groups: [up.pid], command: "harness up --mock", log: upLog });
  await writeRun(run);
  try {
    const online = await waitFor(`${nodeId} online after harness up`, async () => {
      const { json } = await api(base, "/api/fleet/nodes");
      const node = json.find((entry) => entry.id === nodeId);
      return node?.status === "online" ? node : undefined;
    }, 30_000);
    await log("harness up --mock (Ed25519 challenge-response)", { id: online.id, status: online.status, publicKeyChars: online.publicKey.length });

    // A freshly enrolled node grants nothing; the owner flips the device:exec toggle (same route as the Fleet grant switch).
    const grants = await api(base, `/api/fleet/nodes/${nodeId}/grants`, { method: "PUT", body: { scopes: ["device:exec"] } });
    assert.equal(grants.status, 200, JSON.stringify(grants.json));
    await log("owner grants device:exec", { status: grants.status, grants: grants.json.grants ?? grants.json.grantedScopes ?? grants.json });

    const grant = cli(["grant", "--control-plane", base, "--config-dir", configDir, "--scope", "device:exec", "--ttl", "120", "--reason", "verify cli grant"]);
    assert.equal(grant.exit, 0, grant.stdout);
    const requested = JSON.parse(grant.stdout);
    assert.equal(requested.deviceId, nodeId);
    assert.deepEqual(requested.scopes, ["device:exec"]);
    const queued = await api(base, "/api/fleet/lease-requests");
    assert.equal(queued.json.find((entry) => entry.request.id === requested.id)?.status, "pending");
    await log("harness grant", { ...grant, stdout: requested });
    const approved = await api(base, `/api/fleet/leases/${requested.id}/approve`, { body: {} });
    assert.equal(approved.status, 201);
    const invoke = await api(base, `/api/fleet/nodes/${nodeId}/tools/invoke`, {
      body: { leaseJwt: approved.json.token, request: { invocationId: `verify-cli-${Date.now()}`, toolName: "fs.write", arguments: { path: "cli-proof.txt", content: "harness verified" } } },
    });
    assert.equal(invoke.status, 200, JSON.stringify(invoke.json));
    assert.equal(invoke.json.status, "ok", JSON.stringify(invoke.json));
    const written = await readFile(join(configDir, "files", "cli-proof.txt"), "utf8");
    assert.equal(written, "harness verified");
    await log("lease approved, fs.write on CLI node", { lease: approved.json.id, result: invoke.json, nodeFile: join(configDir, "files/cli-proof.txt"), content: written });

    const revoke = cli(["revoke", "--all", "--control-plane", base, "--config-dir", configDir]);
    assert.equal(revoke.exit, 0, revoke.stdout);
    const revokedLeases = JSON.parse(revoke.stdout);
    assert.ok(revokedLeases.some((lease) => lease.id === approved.json.id && lease.status === "revoked"));
    await log("harness revoke --all", { ...revoke, stdout: revokedLeases.map(({ id, status }) => ({ id, status })) });
    const reused = await api(base, `/api/fleet/nodes/${nodeId}/tools/invoke`, {
      body: { leaseJwt: approved.json.token, request: { invocationId: `verify-cli-reuse-${Date.now()}`, toolName: "fs.read", arguments: { path: "cli-proof.txt" } } },
    });
    assert.equal(reused.status, 403);
    await log("revoked lease reuse on CLI node", { status: reused.status, error: reused.json?.error });
    const missing = cli(["revoke", "--config-dir", configDir]);
    assert.equal(missing.exit, 1);
    await log("harness revoke without --all", missing);
  } finally {
    if (groupAlive(up.pid)) signalGroup(up.pid, "SIGTERM");
    await waitFor("harness up to exit", async () => groupAlive(up.pid) ? undefined : true, 10_000).catch(() => signalGroup(up.pid, "SIGKILL"));
    await log("harness up stopped", { pgid: up.pid, alive: groupAlive(up.pid) });
  }
}

await main(async () => {
  const { runId, values } = args({ suite: { type: "string" } });
  const suite = values.suite ?? "all";
  if (!["do-ws", "harness-cli", "all"].includes(suite)) throw new Error("--suite must be do-ws, harness-cli, or all");
  const run = await readRun(runId);
  if (!run?.readyAt) throw new Error(`Run ${runId} is not launched. Run launch.mjs and doctor.mjs first.`);
  if (suite !== "harness-cli") {
    const path = join(run.evidenceDir, "do-ws-transcript.log");
    await writeFile(path, "");
    await doWs(run, transcript(path), await importProtocol());
    console.log(`PASS  do-ws (transcript ${path})`);
  }
  if (suite !== "do-ws") {
    const path = join(run.evidenceDir, "harness-cli-transcript.log");
    await writeFile(path, "");
    await harness(run, transcript(path));
    console.log(`PASS  harness-cli (transcript ${path})`);
  }
});
