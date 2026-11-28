import { setTimeout as delay } from "node:timers/promises";
import WebSocket from "ws";
import {
  AUTH_CHALLENGE_TTL_MS,
  FrameReassembler,
  TRANSPORT_ENVELOPE_MAX_BYTES,
  WS_HEARTBEAT_INTERVAL_MS,
  WS_KEEPALIVE_PING,
  WS_KEEPALIVE_PONG,
  WS_LIVENESS_TIMEOUT_MS,
  encodeChunkedFrames,
  importPrivateKeyBase64Url,
  signChallengeNonce,
} from "@cloud-weave/protocol";
import type { WsFrame } from "@cloud-weave/protocol";
import { accessHeaders } from "./config.js";
import type { RegisteredConfig } from "./config.js";

export interface NodeConnection {
  send(frame: WsFrame): Promise<void>;
  signal: AbortSignal;
}

export interface NodeWsClientOptions {
  authenticated?: (session: NodeConnection) => void;
  frame: (frame: WsFrame, session: NodeConnection) => void | Promise<void>;
  log?: (message: string) => void;
  challengeTimeoutMs?: number;
  heartbeatIntervalMs?: number;
  livenessTimeoutMs?: number;
  reconnectInitialMs?: number;
}

export class NodeWsClient {
  private readonly privateKey: Promise<CryptoKey>;

  constructor(private readonly config: RegisteredConfig, private readonly options: NodeWsClientOptions) {
    this.privateKey = importPrivateKeyBase64Url(config.privateKey);
  }

  async run(signal: AbortSignal): Promise<void> {
    await this.privateKey;
    const initialBackoff = this.options.reconnectInitialMs ?? 250;
    let backoff = initialBackoff;
    while (!signal.aborted) {
      let authenticated = false;
      try {
        await this.connectOnce(signal, () => { authenticated = true; });
      } catch (error) {
        if (!signal.aborted) this.options.log?.(`${this.config.id}: ${error instanceof Error ? error.message : "Connection failed"}`);
      }
      if (signal.aborted) return;
      if (authenticated) backoff = initialBackoff;
      await delay(backoff, undefined, { signal }).catch(() => undefined);
      backoff = Math.min(backoff * 2, 8000);
    }
  }

  private connectOnce(parentSignal: AbortSignal, authenticated: () => void): Promise<void> {
    const url = new URL(`/ws/node/${encodeURIComponent(this.config.id)}`, this.config.controlPlane);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    const challengeTimeoutMs = this.options.challengeTimeoutMs ?? AUTH_CHALLENGE_TTL_MS;
    const heartbeatIntervalMs = this.options.heartbeatIntervalMs ?? WS_HEARTBEAT_INTERVAL_MS;
    const livenessTimeoutMs = this.options.livenessTimeoutMs ?? WS_LIVENESS_TIMEOUT_MS;

    return new Promise<void>((resolve, reject) => {
      const socket = new WebSocket(url, {
        headers: accessHeaders(),
        maxPayload: TRANSPORT_ENVELOPE_MAX_BYTES,
        handshakeTimeout: 10_000,
      });
      const abort = new AbortController();
      const reassembler = new FrameReassembler();
      let queue = Promise.resolve();
      let outbound = Promise.resolve();
      let phase: "new" | "challenged" | "ready" = "new";
      let heartbeat: NodeJS.Timeout | undefined;
      let lastPong = Date.now();
      let settled = false;

      const session: NodeConnection = {
        signal: abort.signal,
        send: (frame) => {
          const task = outbound.then(async () => {
            abort.signal.throwIfAborted();
            const chunks = await encodeChunkedFrames(frame);
            for (const chunk of chunks) {
              await new Promise<void>((sent, failed) => socket.send(JSON.stringify(chunk), (error) => (error ? failed(error) : sent())));
            }
          });
          outbound = task.catch(() => undefined);
          return task;
        },
      };

      const close = () => socket.terminate();
      const deadline = setTimeout(close, challengeTimeoutMs);
      const cleanup = () => {
        abort.abort();
        clearTimeout(deadline);
        clearInterval(heartbeat);
        parentSignal.removeEventListener("abort", close);
      };
      const fail = (error: unknown) => {
        if (settled) return;
        settled = true;
        cleanup();
        socket.terminate();
        reject(error);
      };
      const done = () => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve();
      };

      socket.on("open", () => {
        void session.send({ type: "hello", deviceId: this.config.id, version: "0.1.0" }).catch(fail);
      });
      socket.on("message", (data, binary) => {
        queue = queue.then(async () => {
          if (binary) throw new Error("Expected a text transport envelope");
          const text = data.toString();
          if (text === WS_KEEPALIVE_PONG && phase === "ready") {
            lastPong = Date.now();
            return;
          }
          const frame = await reassembler.push(JSON.parse(text));
          if (!frame) return;
          if (phase === "new" && frame.type === "auth_challenge") {
            if (frame.expiresAtMs <= Date.now()) throw new Error("Device authentication challenge expired");
            const signature = await signChallengeNonce(await this.privateKey, frame.nonce);
            phase = "challenged";
            await session.send({ type: "auth_response", deviceId: this.config.id, signature });
          } else if (phase === "challenged" && frame.type === "auth_ok" && frame.deviceId === this.config.id) {
            phase = "ready";
            clearTimeout(deadline);
            lastPong = Date.now();
            heartbeat = setInterval(() => {
              if (Date.now() - lastPong > livenessTimeoutMs) return close();
              socket.send(WS_KEEPALIVE_PING, (error) => { if (error) fail(error); });
              void session.send({ type: "heartbeat", deviceId: this.config.id, timestampMs: Date.now() }).catch(fail);
            }, heartbeatIntervalMs);
            authenticated();
            this.options.authenticated?.(session);
          } else if (phase === "ready") {
            await this.options.frame(frame, session);
          } else {
            throw new Error("Unexpected device authentication frame");
          }
        }).catch(fail);
      });
      socket.on("error", fail);
      socket.on("close", (code) => {
        if (!parentSignal.aborted && phase !== "ready") {
          fail(new Error(`Authentication connection closed (${code})`));
        } else {
          done();
        }
      });
      parentSignal.addEventListener("abort", close, { once: true });
      if (parentSignal.aborted) close();
    });
  }
}
