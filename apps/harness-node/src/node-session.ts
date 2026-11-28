import { setTimeout as delay } from "node:timers/promises";
import { isKnownDeviceTool } from "@cloud-weave/protocol";
import type { ToolInvokeResult, WsFrame } from "@cloud-weave/protocol";
import { z } from "zod";
import type { LeaseVerifier } from "./lease-verifier.js";
import type { NodeRuntime } from "./runtime.js";
import type { NodeConnection } from "./ws-client.js";

type ToolInvokeFrame = Extract<WsFrame, { type: "tool_invoke" }>;
type InferenceRequestFrame = Extract<WsFrame, { type: "inference_request" }>;

const MAX_TOOL_OUTPUT_BYTES = 900_000;
const MAX_SEEN_STREAMS = 8_192;
const DEFAULT_MAX_CONCURRENT_JOBS = 16;
const DEFAULT_TELEMETRY_INTERVAL_MS = 5_000;
const DELTA_CHUNK_PATTERN = /[\s\S]{1,24000}/gu;

export function splitDeltas(text: string): string[] {
  return text.match(DELTA_CHUNK_PATTERN) ?? [];
}

function errorText(error: unknown): string {
  return (error instanceof Error ? error.message : "Node operation failed").slice(0, 3000);
}

interface ActiveJob {
  readonly leaseId: string;
  readonly controller: AbortController;
  readonly task: Promise<void>;
}

export interface NodeSessionDeps {
  deviceId: string;
  leases: LeaseVerifier;
  runtime: NodeRuntime;
  telemetryIntervalMs?: number;
  maxConcurrentJobs?: number;
  log?: (message: string) => void;
}

export class NodeSession {
  private readonly deviceId: string;
  private readonly leases: LeaseVerifier;
  private readonly runtime: NodeRuntime;
  private readonly telemetryIntervalMs: number;
  private readonly maxConcurrentJobs: number;
  private readonly log?: (message: string) => void;
  private readonly jobs = new Map<string, ActiveJob>();
  private readonly seen = new Set<string>();
  private readonly lifecycle = new AbortController();
  private telemetryController?: AbortController;
  private telemetryTask?: Promise<void>;

  constructor(deps: NodeSessionDeps) {
    this.deviceId = deps.deviceId;
    this.leases = deps.leases;
    this.runtime = deps.runtime;
    this.telemetryIntervalMs = deps.telemetryIntervalMs ?? DEFAULT_TELEMETRY_INTERVAL_MS;
    this.maxConcurrentJobs = deps.maxConcurrentJobs ?? DEFAULT_MAX_CONCURRENT_JOBS;
    this.log = deps.log;
  }

  onAuthenticated(connection: NodeConnection): void {
    this.log?.(`${this.deviceId}: authenticated`);
    this.leases.clear();
    this.seen.clear();
    this.telemetryController?.abort();
    const controller = new AbortController();
    this.telemetryController = controller;
    const signal = AbortSignal.any([this.lifecycle.signal, connection.signal, controller.signal]);
    this.telemetryTask = this.runTelemetry(connection, signal).catch((error: unknown) => {
      if (!signal.aborted) {
        this.log?.(`${this.deviceId}: telemetry failed: ${errorText(error)}`);
      }
    });
  }

  async handleFrame(frame: WsFrame, connection: NodeConnection): Promise<void> {
    if (frame.type === "lease_push") {
      await this.leases.push(frame.lease, frame.token);
      return;
    }
    if (frame.type === "lease_revoke") {
      this.leases.revoke(frame.leaseId);
      for (const job of this.jobs.values()) {
        if (job.leaseId === frame.leaseId) job.controller.abort(new Error("Lease revoked"));
      }
      return;
    }
    if (frame.type === "tool_invoke" || frame.type === "inference_request") {
      const { streamId, leaseId } = frame;
      if (!leaseId || this.seen.has(streamId) || this.jobs.size >= this.maxConcurrentJobs) {
        await connection.send({
          type: "error",
          streamId,
          code: "invalid_stream",
          message: "Invalid, repeated, or overloaded invocation stream",
        });
        return;
      }
      this.recordSeen(streamId);
      const controller = new AbortController();
      const signal = AbortSignal.any([this.lifecycle.signal, connection.signal, controller.signal]);
      const run = frame.type === "tool_invoke"
        ? this.invoke(frame, leaseId, connection, signal)
        : this.infer(frame, leaseId, connection, signal);
      const task = run.catch(async (error: unknown) => {
        if (!connection.signal.aborted && !this.lifecycle.signal.aborted) {
          await connection.send({
            type: "error",
            streamId,
            code: "node_operation_failed",
            message: errorText(error),
          });
        }
      }).catch(() => undefined).finally(() => {
        this.jobs.delete(streamId);
      });
      this.jobs.set(streamId, { leaseId, controller, task });
      return;
    }
    throw new Error("Unexpected frame from the control plane");
  }

  async close(): Promise<void> {
    this.lifecycle.abort(new Error("Node session closed"));
    this.telemetryController?.abort();
    for (const job of this.jobs.values()) {
      job.controller.abort(new Error("Node session closed"));
    }
    const pending: Promise<unknown>[] = [...this.jobs.values()].map((job) => job.task);
    if (this.telemetryTask) pending.push(this.telemetryTask);
    await Promise.allSettled(pending);
    await this.runtime.close();
  }

  private recordSeen(streamId: string): void {
    this.seen.add(streamId);
    if (this.seen.size > MAX_SEEN_STREAMS) {
      const oldest = this.seen.values().next().value;
      if (oldest !== undefined) this.seen.delete(oldest);
    }
  }

  private async runTelemetry(connection: NodeConnection, signal: AbortSignal): Promise<void> {
    while (!signal.aborted) {
      const hardware = await this.runtime.probeHardware();
      if (signal.aborted) return;
      await connection.send({ type: "telemetry", deviceId: this.deviceId, hardware });
      await delay(this.telemetryIntervalMs, undefined, { signal });
    }
  }

  private async invoke(
    frame: ToolInvokeFrame,
    leaseId: string,
    connection: NodeConnection,
    signal: AbortSignal,
  ): Promise<void> {
    const { request, streamId } = frame;
    const { toolName, arguments: args, invocationId } = request;
    let sequence = 0;
    let pending = Promise.resolve();
    const onChunk = (chunk: string) => {
      for (const delta of splitDeltas(chunk)) {
        const index = sequence++;
        pending = pending.then(() => connection.send({
          type: "tool_chunk",
          streamId,
          sequence: index,
          delta,
          done: false,
        }));
        void pending.catch(() => undefined);
      }
    };

    let result: ToolInvokeResult;
    try {
      if (!isKnownDeviceTool(toolName)) throw new Error("Unknown device tool");
      await this.leases.verifyInvocation(leaseId, { toolName });
      signal.throwIfAborted();
      const output = await this.runtime.invokeTool(toolName, args, { signal, onChunk });
      const data = z.json().parse(output);
      if (Buffer.byteLength(JSON.stringify(data)) > MAX_TOOL_OUTPUT_BYTES) {
        throw new Error("Tool result exceeded the size limit");
      }
      await pending;
      signal.throwIfAborted();
      result = { invocationId, status: "ok", output: data };
    } catch (error) {
      await pending.catch(() => undefined);
      result = { invocationId, status: "error", error: errorText(error) };
    }
    await connection.send({ type: "tool_result", streamId, result });
  }

  private async infer(
    frame: InferenceRequestFrame,
    leaseId: string,
    connection: NodeConnection,
    signal: AbortSignal,
  ): Promise<void> {
    await this.leases.verifyInvocation(leaseId, { scope: "device:inference" });
    signal.throwIfAborted();
    let sequence = 0;
    for await (const event of this.runtime.streamInference(frame, signal)) {
      signal.throwIfAborted();
      const text = frame.encoding === "ndjson"
        ? JSON.stringify(event) + "\n"
        : event.type === "text" ? event.delta : "";
      for (const delta of splitDeltas(text)) {
        await connection.send({
          type: "inference_chunk",
          streamId: frame.streamId,
          sequence: sequence++,
          delta,
          done: false,
        });
      }
    }
    signal.throwIfAborted();
    await connection.send({
      type: "inference_chunk",
      streamId: frame.streamId,
      sequence,
      delta: "",
      done: true,
    });
  }
}
