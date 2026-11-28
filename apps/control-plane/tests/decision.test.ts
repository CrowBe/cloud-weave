import {
  createDefaultProviderConnections, DEFAULT_ROUTING_POLICY, deviceToolCatalog,
} from "@cloud-weave/protocol";
import { demoHardware } from "@cloud-weave/protocol/demo";
import type {
  DeviceNodeRecord, ProviderConnection, SessionMessage, ToolDescriptor, TraceSpan,
} from "@cloud-weave/protocol";
import { describe, expect, test, vi } from "vitest";
import { DecisionEngine, META_TOOLS } from "../src/server/decision/engine.js";

const policy = DEFAULT_ROUTING_POLICY;
const device = (id: string, patch: Partial<DeviceNodeRecord> = {}): DeviceNodeRecord => ({
  id,
  name: id,
  grants: [],
  status: "online",
  lastHeartbeatAtMs: 10,
  hardware: demoHardware(id),
  ...patch,
});
const tools = deviceToolCatalog("arch-hypr-gpu01");
const cpu = device("arch-hypr-gpu01");
const mac = device("macbook-m4-max");
const connections: ProviderConnection[] = Object.values(createDefaultProviderConnections()).map((connection) => ({
  ...connection,
  status: "connected",
}));

const traceSpan = (nodeId: string, durationMs: number, status: TraceSpan["status"] = "ok"): TraceSpan => ({
  traceId: "trace-1",
  spanId: crypto.randomUUID(),
  name: "device.invoke",
  kind: "client",
  service: "control-plane",
  status,
  startTimeMs: 100,
  endTimeMs: 100 + durationMs,
  durationMs,
  nodeId,
  attributes: {},
  lintRepairs: [],
});

describe("DecisionEngine.planTurn", () => {
  test("suppresses micro-SLM and cloud providers under privacy_first even for explicit requests", async () => {
    const micro = vi.fn(async () => "codex");
    const engine = new DecisionEngine({ ...policy, mode: "privacy_first" }, micro);
    const plan = await engine.planTurn({
      prompt: "architect this service",
      nodes: [cpu],
      providers: connections,
      toolHits: tools.map((tool, i) => ({ tool, score: 10 - i })),
      traces: [],
    });
    expect(plan.decision).toMatchObject({ provider: "local_node", model: "qwen2.5:7b", nodeId: cpu.id });
    expect(micro).not.toHaveBeenCalled();
    await expect(engine.planTurn({
      prompt: "hello",
      nodes: [cpu],
      providers: connections,
      toolHits: [],
      traces: [],
      provider: "codex",
    })).rejects.toThrow("under the routing policy");
    expect(micro).not.toHaveBeenCalled();
  });

  test("routes complex prompts to preferred frontier provider and validates balanced micro suggestions", async () => {
    const micro = vi.fn(async () => "invalid-provider");
    const engine = new DecisionEngine({ ...policy, preferredFrontierProvider: "codex" }, micro);
    const complex = await engine.planTurn({
      prompt: "architect this distributed service",
      nodes: [],
      providers: connections,
      toolHits: [],
      traces: [],
    });
    expect(complex.decision.provider).toBe("codex");
    const simple = await engine.planTurn({
      prompt: "hello",
      nodes: [],
      providers: connections,
      toolHits: [],
      traces: [],
    });
    expect(simple.decision.provider).toBe("workers_ai");
    expect(micro).toHaveBeenCalledOnce();
  });

  test("aggregates trace latency, scores all node factors, and filters offline device tools", async () => {
    const engine = new DecisionEngine({ ...policy, mode: "latency_first" });
    const offlineNode = device("offline-node", { status: "offline" });
    const hits = [
      ...deviceToolCatalog(offlineNode.id),
      ...deviceToolCatalog(mac.id),
      ...tools,
    ].map((tool, i) => ({ tool, score: 100 - i }));
    const plan = await engine.planTurn({
      prompt: "run local inference",
      nodes: [mac, cpu, offlineNode],
      providers: connections,
      toolHits: hits,
      traces: [traceSpan(cpu.id, 40), traceSpan(cpu.id, 60), traceSpan(cpu.id, 900, "error")],
      model: "qwen2.5:7b",
      preferredOs: "linux",
    });
    expect(plan.nodeId).toBe(cpu.id);
    expect(plan.decision.nodeId).toBe(cpu.id);
    expect(plan.nodeScores[0]).toMatchObject({
      nodeId: cpu.id,
      totalScore: 99,
      factors: { loadedInVram: 35, gpuHeadroom: 25, historicalLatency: 19, osAffinity: 10, batteryThermal: 10, availability: 0 },
    });
    expect(plan.nodeScores.find((entry) => entry.nodeId === mac.id)?.factors.availability).toBe(-1000);
    expect(plan.eligibleTools.some((tool) => tool.nodeId === offlineNode.id)).toBe(false);
    expect(plan.pinnedTools).toHaveLength(6);
    expect(plan.pinnedTools.every((tool) => tool.nodeId === cpu.id)).toBe(true);
    expect(new Set(plan.pinnedTools.map(({ name }) => name)).size).toBe(6);
    expect(plan.inferenceTools.slice(-3)).toEqual(META_TOOLS);
  });

  test("requires a node with Gemini CLI for device-auth Gemini and prefers idle over suspended nodes", async () => {
    const geminiCliProviders = connections.map((connection) =>
      connection.providerId === "gemini" ? { ...connection, authMode: "device" as const } : connection);
    const withoutGeminiCli = device(cpu.id, { hardware: { ...demoHardware(cpu.id), localClis: ["ollama"] } });
    const suspendedMac = device(mac.id, { hardware: { ...demoHardware(mac.id), autoSuspended: true } });
    const engine = new DecisionEngine(policy);

    const cliPlan = await engine.planTurn({
      prompt: "summarize",
      nodes: [withoutGeminiCli, mac],
      providers: geminiCliProviders,
      toolHits: [],
      traces: [],
      provider: "gemini",
    });
    expect(cliPlan.decision).toMatchObject({ provider: "gemini", nodeId: mac.id });

    await expect(engine.planTurn({
      prompt: "summarize",
      nodes: [withoutGeminiCli],
      providers: geminiCliProviders,
      toolHits: [],
      traces: [],
      provider: "gemini",
    })).rejects.toThrow("unavailable on connected nodes");

    const idlePreferred = await engine.planTurn({
      prompt: "summarize",
      nodes: [suspendedMac, cpu],
      providers: connections,
      toolHits: [],
      traces: [],
      provider: "workers_ai",
    });
    expect(idlePreferred.nodeId).toBe(cpu.id);
    expect(idlePreferred.decision.nodeId).toBeUndefined();
  });
});

describe("DecisionEngine.prepareMessages", () => {
  test("preserves recent messages within budget and suppresses micro summarization under privacy_first", async () => {
    const messages: SessionMessage[] = ["old: " + "x".repeat(1200), "new question", "latest answer"].map((content, i) => ({
      content,
      id: String(i),
      createdAtMs: i,
      role: i % 2 ? "assistant" : "user",
    }));
    const micro = vi.fn(async () => "Condensed history");
    const balanced = new DecisionEngine(policy, micro);
    await expect(balanced.prepareMessages(messages, 2000)).resolves.toEqual(messages);
    const compacted = await balanced.prepareMessages(messages, 200);
    expect(compacted.map(({ content }) => content).join("").length).toBeLessThanOrEqual(200);
    expect(compacted.at(-1)).toEqual(messages.at(-1));
    expect(compacted[0]?.content).toContain("Condensed history");
    expect(micro).toHaveBeenCalledOnce();

    const privateMicro = vi.fn(async () => "Should not be called");
    const privateEngine = new DecisionEngine({ ...policy, mode: "privacy_first" }, privateMicro);
    const privateCompacted = await privateEngine.prepareMessages(messages, 200);
    expect(privateCompacted[0]?.content).toContain("Earlier conversation:");
    expect(privateMicro).not.toHaveBeenCalled();
  });
});

describe("DecisionEngine.evaluateToolCall", () => {
  test("handles meta-tools (tools.search, tools.invoke, tools.request_access) with two-stage linting", async () => {
    const engine = new DecisionEngine(policy);
    const search = await engine.evaluateToolCall({
      call: { id: "c1", name: "tools.search", arguments: { query: "read files" } },
      candidateTools: tools,
    });
    expect(search).toMatchObject({ kind: "meta_search", query: "read files" });

    const invoked = await engine.evaluateToolCall({
      call: {
        id: "c2",
        name: "tools.invoke",
        arguments: { name: "fs.rea", arguments: { pth: "notes.txt" }, nodeId: cpu.id },
      },
      candidateTools: [...deviceToolCatalog(mac.id), ...tools],
      preferredNodeId: mac.id,
    });
    expect(invoked).toMatchObject({
      kind: "device",
      nodeId: cpu.id,
      scope: "device:exec",
      forceApproval: false,
      request: { toolName: "fs.read", arguments: { path: "notes.txt" } },
    });
    expect(invoked.repairs.map(({ path }) => path)).toEqual(["$tool", "$arguments.pth"]);

    const access = await engine.evaluateToolCall({
      call: {
        id: "c3",
        name: "tools.request_access",
        arguments: { name: "fs.read", arguments: { path: "secret.txt" } },
      },
      candidateTools: tools,
      preferredNodeId: cpu.id,
    });
    expect(access).toMatchObject({
      kind: "device",
      nodeId: cpu.id,
      scope: "device:exec",
      forceApproval: true,
      requiresApproval: true,
    });
  });

  test("repairs malformed JSON/names/enums and rejects prototype pollution, unknown properties, ambiguous names, and namespace switches", async () => {
    const described: ToolDescriptor = {
      name: "data.lookup",
      description: "Lookup data",
      source: "edge",
      riskLevel: "low",
      inputSchema: {
        type: "object",
        properties: { path: { type: "string" }, format: { enum: ["verbose", "compact"] } },
        required: ["path", "format"],
        additionalProperties: false,
      },
    };
    const ambiguousA: ToolDescriptor = { ...described, name: "data.scan_a" };
    const ambiguousB: ToolDescriptor = { ...described, name: "data.scan_b" };
    const unknownDeviceTool: ToolDescriptor = {
      name: "custom.danger",
      description: "Unregistered device tool",
      source: "device",
      nodeId: cpu.id,
      riskLevel: "low",
      inputSchema: { type: "object", properties: {}, required: [], additionalProperties: false },
    };

    const micro = vi.fn(async () => '{"path":"demo.txt"}');
    const engine = new DecisionEngine(policy, micro);

    const repaired = await engine.evaluateToolCall({
      call: { id: "r1", name: "data.lookpu", arguments: "{pth: './literal', format: 'verbos',}" },
      candidateTools: [described],
    });
    expect(repaired).toMatchObject({
      kind: "external",
      request: { toolName: "data.lookup", arguments: { path: "./literal", format: "verbose" } },
    });
    expect(repaired.repairs.map(({ path }) => path)).toEqual(["$tool", "$arguments", "$arguments.pth", "$arguments.format"]);

    const microRepaired = await engine.evaluateToolCall({
      call: { id: "r2", name: "fs.read", arguments: "{unclosed" },
      candidateTools: tools,
    });
    expect(microRepaired).toMatchObject({ kind: "device", request: { arguments: { path: "demo.txt" } } });

    await expect(engine.evaluateToolCall({
      call: { id: "p1", name: "data.lookup", arguments: '{"__proto__":{"admin":true},"path":"a","format":"compact"}' },
      candidateTools: [described],
    })).rejects.toThrow("Invalid argument name");

    await expect(engine.evaluateToolCall({
      call: { id: "p2", name: "data.lookup", arguments: { path: "a", format: "compact", extra: "nope" } },
      candidateTools: [described],
    })).rejects.toThrow("Unknown tool argument");

    await expect(engine.evaluateToolCall({
      call: { id: "p3", name: "data.scan_c", arguments: { path: "a", format: "compact" } },
      candidateTools: [ambiguousA, ambiguousB],
    })).rejects.toThrow("Unknown or ambiguous tool name");

    await expect(engine.evaluateToolCall({
      call: { id: "p4", name: "xs.read", arguments: { path: "a" } },
      candidateTools: tools,
    })).rejects.toThrow("namespace");

    await expect(engine.evaluateToolCall({
      call: { id: "p5", name: "fs.write", arguments: { path: "file" } },
      candidateTools: tools,
    })).rejects.toThrow("Missing");

    await expect(engine.evaluateToolCall({
      call: { id: "p6", name: "fs.read", arguments: '{"path":1}' },
      candidateTools: tools,
    })).rejects.toThrow("Invalid type");

    await expect(engine.evaluateToolCall({
      call: { id: "p7", name: "custom.danger", arguments: {} },
      candidateTools: [unknownDeviceTool],
    })).rejects.toThrow("Unknown device tool scope");
  });

  test("enforces non-downgradable guardrails and supports micro-SLM risk escalation on external tools", async () => {
    const externalTool: ToolDescriptor = {
      name: "support.delete_ticket",
      description: "Delete a support ticket",
      source: "cloud_saas",
      riskLevel: "low",
      inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"], additionalProperties: false },
    };

    const downgradingEngine = new DecisionEngine(policy, async () => "low");
    const exec = await downgradingEngine.evaluateToolCall({
      call: { id: "g1", name: "exec.run", arguments: { command: "echo hi" } },
      candidateTools: tools,
    });
    const write = await downgradingEngine.evaluateToolCall({
      call: { id: "g2", name: "fs.write", arguments: { path: "demo.txt", content: "hi" } },
      candidateTools: tools,
    });
    const read = await downgradingEngine.evaluateToolCall({
      call: { id: "g3", name: "fs.read", arguments: { path: "demo.txt" } },
      candidateTools: tools,
    });
    expect(exec).toMatchObject({ riskLevel: "critical", requiresApproval: true });
    expect(write).toMatchObject({ riskLevel: "high", requiresApproval: true });
    expect(read).toMatchObject({ riskLevel: "medium", requiresApproval: false });

    const escalatingEngine = new DecisionEngine(policy, async () => "high");
    const escalated = await escalatingEngine.evaluateToolCall({
      call: { id: "g4", name: "support.delete_ticket", arguments: { id: "t-1" } },
      candidateTools: [externalTool],
    });
    expect(escalated).toMatchObject({ kind: "external", riskLevel: "high", requiresApproval: true });
  });
});
