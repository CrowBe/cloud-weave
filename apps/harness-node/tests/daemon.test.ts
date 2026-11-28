import {
  DEFAULT_LEASE_AUDIENCE,
  DEFAULT_LEASE_ISSUER,
  exportPublicKeyBase64Url,
  generateEd25519KeyPair,
  issueCapabilityLease,
} from "@cloud-weave/protocol";
import { demoHardware } from "@cloud-weave/protocol/demo";
import type { DeviceGrantScope, InferenceDelta, WsFrame } from "@cloud-weave/protocol";
import { describe, expect, test } from "vitest";
import { LeaseVerifier } from "../src/lease-verifier.js";
import { NodeSession } from "../src/node-session.js";
import type { NodeRuntime, ToolExecutionContext } from "../src/runtime.js";
import type { NodeConnection } from "../src/ws-client.js";

function createTestConnection(options: { sendDelayMs?: (frame: WsFrame) => number } = {}) {
  const controller = new AbortController();
  const sent: WsFrame[] = [];
  const waiters: Array<{ predicate: (frame: WsFrame) => boolean; resolve: (frame: WsFrame) => void }> = [];

  const connection: NodeConnection = {
    signal: controller.signal,
    async send(frame) {
      const delayMs = options.sendDelayMs?.(frame) ?? 0;
      if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
      sent.push(frame);
      for (let i = waiters.length - 1; i >= 0; i--) {
        const waiter = waiters[i];
        if (waiter && waiter.predicate(frame)) {
          waiters.splice(i, 1);
          waiter.resolve(frame);
        }
      }
    },
  };

  function waitForFrame(predicate: (frame: WsFrame) => boolean): Promise<WsFrame> {
    const existing = sent.find(predicate);
    if (existing) return Promise.resolve(existing);
    return new Promise((resolve) => {
      waiters.push({ predicate, resolve });
    });
  }

  return { connection, controller, sent, waitForFrame };
}

function createStubRuntime(overrides: Partial<NodeRuntime> = {}): NodeRuntime {
  return {
    async invokeTool(_name, _args, _context) {
      return { ok: true };
    },
    async *streamInference(_frame, _signal) {
      yield { type: "thought", delta: "thinking" };
      yield { type: "text", delta: "hello world" };
      yield { type: "usage", tokensIn: 4, tokensOut: 2 };
      yield { type: "done" };
    },
    async probeHardware() {
      return demoHardware("arch-hypr-gpu01");
    },
    async close() {},
    ...overrides,
  };
}

async function createLeaseHarness(deviceId = "node-1") {
  const keys = await generateEd25519KeyPair();
  const publicKey = await exportPublicKeyBase64Url(keys.publicKey);
  const leases = new LeaseVerifier(publicKey, deviceId);

  async function mint(leaseId: string, scopes: DeviceGrantScope[]) {
    const issued = await issueCapabilityLease(keys.privateKey, {
      id: `req-${leaseId}`,
      deviceId,
      requestedBy: "owner-1",
      scopes,
      requestedAtMs: Date.now(),
      durationMs: 60_000,
    }, {
      leaseId,
      issuer: DEFAULT_LEASE_ISSUER,
      audience: DEFAULT_LEASE_AUDIENCE,
    });
    return issued;
  }

  return { leases, mint };
}

describe("NodeSession", () => {
  test("aborts in-flight jobs bound to a revoked lease without affecting other leases", async () => {
    const { leases, mint } = await createLeaseHarness();
    let abortedA = false;
    let releaseB: (() => void) | undefined;
    let resolveStartedA: (() => void) | undefined;
    const startedA = new Promise<void>((resolve) => { resolveStartedA = resolve; });
    let resolveStartedB: (() => void) | undefined;
    const startedB = new Promise<void>((resolve) => { resolveStartedB = resolve; });
    const runtime = createStubRuntime({
      async invokeTool(_name, args, { signal }) {
        const key = (args as { path: string }).path;
        if (key === "a.txt") {
          resolveStartedA?.();
          return await new Promise((_resolve, reject) => {
            signal.addEventListener("abort", () => {
              abortedA = true;
              reject(signal.reason ?? new Error("aborted"));
            }, { once: true });
          });
        }
        resolveStartedB?.();
        await new Promise<void>((resolve) => { releaseB = resolve; });
        return { key };
      },
    });
    const session = new NodeSession({ deviceId: "node-1", leases, runtime, telemetryIntervalMs: 60_000 });
    const { connection, waitForFrame } = createTestConnection();

    try {
      const leaseA = await mint("lease-a", ["device:exec"]);
      const leaseB = await mint("lease-b", ["device:exec"]);
      await session.handleFrame({ type: "lease_push", ...leaseA }, connection);
      await session.handleFrame({ type: "lease_push", ...leaseB }, connection);

      await session.handleFrame({
        type: "tool_invoke",
        streamId: "stream-a",
        leaseId: "lease-a",
        request: { invocationId: "inv-a", toolName: "fs.read", arguments: { path: "a.txt" } },
      }, connection);
      await session.handleFrame({
        type: "tool_invoke",
        streamId: "stream-b",
        leaseId: "lease-b",
        request: { invocationId: "inv-b", toolName: "fs.read", arguments: { path: "b.txt" } },
      }, connection);

      await Promise.all([startedA, startedB]);
      await session.handleFrame({ type: "lease_revoke", leaseId: "lease-a" }, connection);
      const resultA = await waitForFrame((f) => f.type === "tool_result" && f.streamId === "stream-a");
      expect(abortedA).toBe(true);
      expect(resultA).toEqual({
        type: "tool_result",
        streamId: "stream-a",
        result: { invocationId: "inv-a", status: "error", error: "Lease revoked" },
      });

      releaseB?.();
      const resultB = await waitForFrame((f) => f.type === "tool_result" && f.streamId === "stream-b");
      expect(resultB).toEqual({
        type: "tool_result",
        streamId: "stream-b",
        result: { invocationId: "inv-b", status: "ok", output: { key: "b.txt" } },
      });
    } finally {
      await session.close();
    }
  });

  test("rejects missing leaseId, replayed streamIds, and calls exceeding concurrency limit", async () => {
    const { leases, mint } = await createLeaseHarness();
    const resolvers: Array<() => void> = [];
    let resolveBothStarted: (() => void) | undefined;
    const bothStarted = new Promise<void>((resolve) => { resolveBothStarted = resolve; });
    const runtime = createStubRuntime({
      async invokeTool() {
        await new Promise<void>((resolve) => {
          resolvers.push(resolve);
          if (resolvers.length === 2) resolveBothStarted?.();
        });
        return { ok: true };
      },
    });
    const session = new NodeSession({ deviceId: "node-1", leases, runtime, maxConcurrentJobs: 2, telemetryIntervalMs: 60_000 });
    const { connection, sent, waitForFrame } = createTestConnection();

    try {
      const lease = await mint("lease-1", ["device:exec"]);
      await session.handleFrame({ type: "lease_push", ...lease }, connection);

      // Missing leaseId
      await session.handleFrame({
        type: "tool_invoke",
        streamId: "stream-missing-lease",
        request: { invocationId: "inv-0", toolName: "fs.stat", arguments: { path: "." } },
      }, connection);
      expect(sent.at(-1)).toMatchObject({ type: "error", streamId: "stream-missing-lease", code: "invalid_stream" });

      // Two active concurrent jobs fill the cap of 2
      await session.handleFrame({
        type: "tool_invoke",
        streamId: "stream-1",
        leaseId: "lease-1",
        request: { invocationId: "inv-1", toolName: "fs.stat", arguments: { path: "." } },
      }, connection);
      await session.handleFrame({
        type: "tool_invoke",
        streamId: "stream-2",
        leaseId: "lease-1",
        request: { invocationId: "inv-2", toolName: "fs.stat", arguments: { path: "." } },
      }, connection);

      // Third concurrent job is rejected due to concurrency cap
      await session.handleFrame({
        type: "tool_invoke",
        streamId: "stream-3",
        leaseId: "lease-1",
        request: { invocationId: "inv-3", toolName: "fs.stat", arguments: { path: "." } },
      }, connection);
      expect(sent.at(-1)).toMatchObject({ type: "error", streamId: "stream-3", code: "invalid_stream" });

      // Wait for both jobs to enter invokeTool, release them, then verify stream-1 replay is rejected
      await bothStarted;
      while (resolvers.length) resolvers.shift()?.();
      await waitForFrame((f) => f.type === "tool_result" && f.streamId === "stream-1");
      await waitForFrame((f) => f.type === "tool_result" && f.streamId === "stream-2");

      await session.handleFrame({
        type: "tool_invoke",
        streamId: "stream-1",
        leaseId: "lease-1",
        request: { invocationId: "inv-1-replay", toolName: "fs.stat", arguments: { path: "." } },
      }, connection);
      expect(sent.at(-1)).toMatchObject({ type: "error", streamId: "stream-1", code: "invalid_stream" });
    } finally {
      while (resolvers.length) resolvers.shift()?.();
      await session.close();
    }
  });

  test("clears leases and seen streams on re-authentication and emits telemetry", async () => {
    const { leases, mint } = await createLeaseHarness();
    const session = new NodeSession({
      deviceId: "node-1",
      leases,
      runtime: createStubRuntime(),
      telemetryIntervalMs: 60_000,
    });
    const first = createTestConnection();
    const second = createTestConnection();

    try {
      session.onAuthenticated(first.connection);
      const telemetryFrame = await first.waitForFrame((f) => f.type === "telemetry");
      expect(telemetryFrame).toMatchObject({ type: "telemetry", deviceId: "node-1" });

      const lease = await mint("lease-reauth", ["device:exec"]);
      await session.handleFrame({ type: "lease_push", ...lease }, first.connection);
      await session.handleFrame({
        type: "tool_invoke",
        streamId: "stream-reusable",
        leaseId: "lease-reauth",
        request: { invocationId: "inv-1", toolName: "fs.stat", arguments: { path: "." } },
      }, first.connection);
      await first.waitForFrame((f) => f.type === "tool_result" && f.streamId === "stream-reusable");

      // Simulate reconnect / re-authentication
      first.controller.abort();
      session.onAuthenticated(second.connection);
      await second.waitForFrame((f) => f.type === "telemetry");

      // Stream ID is no longer blocked by seen set, but old lease was cleared
      await session.handleFrame({
        type: "tool_invoke",
        streamId: "stream-reusable",
        leaseId: "lease-reauth",
        request: { invocationId: "inv-2", toolName: "fs.stat", arguments: { path: "." } },
      }, second.connection);
      const denied = await second.waitForFrame((f) => f.type === "tool_result" && f.streamId === "stream-reusable");
      expect(denied).toEqual({
        type: "tool_result",
        streamId: "stream-reusable",
        result: { invocationId: "inv-2", status: "error", error: "No capability lease is bound to this stream" },
      });
    } finally {
      first.controller.abort();
      second.controller.abort();
      await session.close();
    }
  });

  test("chunks Unicode surrogate pairs safely and flushes all tool_chunks before tool_result", async () => {
    const { leases, mint } = await createLeaseHarness();
    // Place an emoji (2 UTF-16 code units) across the 24,000 boundary.
    const emojiPayload = "a".repeat(23_999) + "😀" + "b".repeat(50);
    const runtime = createStubRuntime({
      async invokeTool(_name, _args, context: ToolExecutionContext) {
        context.onChunk(emojiPayload);
        context.onChunk("tail");
        return { done: true };
      },
    });
    const session = new NodeSession({ deviceId: "node-1", leases, runtime, telemetryIntervalMs: 60_000 });
    const { connection, sent, waitForFrame } = createTestConnection({
      // Slow down early chunks to confirm tool_result waits for chunk queue flush.
      sendDelayMs: (frame) => (frame.type === "tool_chunk" && frame.sequence === 0 ? 25 : 0),
    });

    try {
      const lease = await mint("lease-chunk", ["device:exec"]);
      await session.handleFrame({ type: "lease_push", ...lease }, connection);
      await session.handleFrame({
        type: "tool_invoke",
        streamId: "stream-unicode",
        leaseId: "lease-chunk",
        request: { invocationId: "inv-unicode", toolName: "exec.run", arguments: { command: "echo" } },
      }, connection);

      await waitForFrame((f) => f.type === "tool_result" && f.streamId === "stream-unicode");

      const chunkFrames = sent.filter((f): f is Extract<WsFrame, { type: "tool_chunk" }> => f.type === "tool_chunk");
      expect(chunkFrames.length).toBe(3);
      expect(chunkFrames.map((f) => f.sequence)).toEqual([0, 1, 2]);
      for (const frame of chunkFrames) {
        // Every chunk must be valid UTF-8 with no lone surrogates (U+FFFD replacement would break equality).
        expect(Buffer.from(frame.delta, "utf8").toString("utf8")).toBe(frame.delta);
      }
      expect(chunkFrames.map((f) => f.delta).join("")).toBe(emojiPayload + "tail");
      expect(sent.at(-1)).toEqual({
        type: "tool_result",
        streamId: "stream-unicode",
        result: { invocationId: "inv-unicode", status: "ok", output: { done: true } },
      });
    } finally {
      await session.close();
    }
  });

  test("enforces 900 KB tool output cap and rejects unknown tools and missing scopes", async () => {
    const { leases, mint } = await createLeaseHarness();
    const runtime = createStubRuntime({
      async invokeTool() {
        return { payload: "x".repeat(905_000) };
      },
    });
    const session = new NodeSession({ deviceId: "node-1", leases, runtime, telemetryIntervalMs: 60_000 });
    const { connection, waitForFrame } = createTestConnection();

    try {
      const lease = await mint("lease-exec", ["device:exec"]);
      await session.handleFrame({ type: "lease_push", ...lease }, connection);

      // Output exceeds 900 KB cap
      await session.handleFrame({
        type: "tool_invoke",
        streamId: "stream-big",
        leaseId: "lease-exec",
        request: { invocationId: "inv-big", toolName: "fs.read", arguments: { path: "big.txt" } },
      }, connection);
      const bigResult = await waitForFrame((f) => f.type === "tool_result" && f.streamId === "stream-big");
      expect(bigResult).toEqual({
        type: "tool_result",
        streamId: "stream-big",
        result: { invocationId: "inv-big", status: "error", error: "Tool result exceeded the size limit" },
      });

      // Unknown tool fails closed
      await session.handleFrame({
        type: "tool_invoke",
        streamId: "stream-unknown",
        leaseId: "lease-exec",
        request: { invocationId: "inv-unknown", toolName: "bogus.tool", arguments: {} },
      }, connection);
      const unknownResult = await waitForFrame((f) => f.type === "tool_result" && f.streamId === "stream-unknown");
      expect(unknownResult).toEqual({
        type: "tool_result",
        streamId: "stream-unknown",
        result: { invocationId: "inv-unknown", status: "error", error: "Unknown device tool" },
      });

      // Missing required scope (desktop.capture requires device:admin)
      await session.handleFrame({
        type: "tool_invoke",
        streamId: "stream-scope",
        leaseId: "lease-exec",
        request: { invocationId: "inv-scope", toolName: "desktop.capture", arguments: {} },
      }, connection);
      const scopeResult = await waitForFrame((f) => f.type === "tool_result" && f.streamId === "stream-scope");
      expect(scopeResult).toMatchObject({
        type: "tool_result",
        streamId: "stream-scope",
        result: { invocationId: "inv-scope", status: "error", error: expect.stringContaining("required scope") },
      });
    } finally {
      await session.close();
    }
  });

  test("encodes inference streams as NDJSON or plain text and enforces inference lease scope", async () => {
    const { leases, mint } = await createLeaseHarness();
    const deltas: InferenceDelta[] = [
      { type: "thought", delta: "plan" },
      { type: "text", delta: "answer-" + "🚀" },
      { type: "usage", tokensIn: 10, tokensOut: 4 },
      { type: "done" },
    ];
    const runtime = createStubRuntime({
      async *streamInference() {
        for (const event of deltas) yield event;
      },
    });
    const session = new NodeSession({ deviceId: "node-1", leases, runtime, telemetryIntervalMs: 60_000 });
    const { connection, sent, waitForFrame } = createTestConnection();

    try {
      const inferLease = await mint("lease-infer", ["device:inference"]);
      await session.handleFrame({ type: "lease_push", ...inferLease }, connection);

      // NDJSON encoding
      await session.handleFrame({
        type: "inference_request",
        streamId: "stream-ndjson",
        leaseId: "lease-infer",
        model: "qwen2.5:7b",
        encoding: "ndjson",
        messages: [{ role: "user", content: "hi" }],
      }, connection);
      await waitForFrame((f) => f.type === "inference_chunk" && f.streamId === "stream-ndjson" && f.done);
      const ndjsonChunks = sent.filter((f): f is Extract<WsFrame, { type: "inference_chunk" }> =>
        f.type === "inference_chunk" && f.streamId === "stream-ndjson" && !f.done);
      const parsedLines = ndjsonChunks.map((f) => f.delta).join("").trim().split("\n").map((line) => JSON.parse(line) as unknown);
      expect(parsedLines).toEqual(deltas);

      // Plain text encoding (default)
      await session.handleFrame({
        type: "inference_request",
        streamId: "stream-text",
        leaseId: "lease-infer",
        model: "qwen2.5:7b",
        messages: [{ role: "user", content: "hi" }],
      }, connection);
      await waitForFrame((f) => f.type === "inference_chunk" && f.streamId === "stream-text" && f.done);
      const textChunks = sent.filter((f): f is Extract<WsFrame, { type: "inference_chunk" }> =>
        f.type === "inference_chunk" && f.streamId === "stream-text" && !f.done);
      expect(textChunks.map((f) => f.delta).join("")).toBe("answer-🚀");

      // Unexpected frame throws
      await expect(session.handleFrame({ type: "heartbeat", deviceId: "node-1", timestampMs: 1 }, connection))
        .rejects.toThrow("Unexpected frame");
    } finally {
      await session.close();
    }
  });
});
