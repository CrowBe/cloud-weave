import { once } from "node:events";
import {
  FrameReassembler,
  WS_KEEPALIVE_PING,
  WS_KEEPALIVE_PONG,
  encodeChunkedFrames,
  exportPrivateKeyBase64Url,
  exportPublicKeyBase64Url,
  generateEd25519KeyPair,
  verifyChallengeNonce,
} from "@cloud-weave/protocol";
import type { WsFrame } from "@cloud-weave/protocol";
import { describe, expect, test } from "vitest";
import { WebSocketServer } from "ws";
import type WebSocket from "ws";
import { NodeWsClient } from "../src/ws-client.js";

async function startServer() {
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(server, "listening");
  const address = server.address();
  if (typeof address === "string" || address === null) throw new Error("Expected a TCP address");
  const close = () => new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
  return { server, port: address.port, close };
}

async function sendFrame(socket: WebSocket, frame: WsFrame) {
  for (const chunk of await encodeChunkedFrames(frame)) socket.send(JSON.stringify(chunk));
}

async function createNodeCredentials(port: number) {
  const keys = await generateEd25519KeyPair();
  const publicKey = await exportPublicKeyBase64Url(keys.publicKey);
  const privateKey = await exportPrivateKeyBase64Url(keys.privateKey);
  return {
    keys,
    config: {
      id: "test-node",
      name: "Test node",
      privateKey,
      publicKey,
      workspacePublicKey: publicKey,
      controlPlane: `http://127.0.0.1:${port}`,
    },
  };
}

describe("NodeWsClient", () => {
  test("responds to a real WebSocket challenge with an Ed25519 signature", async () => {
    const { server, port, close } = await startServer();
    const { keys, config } = await createNodeCredentials(port);
    const controller = new AbortController();
    const nonce = "test-challenge-fd7934";
    let signed = false;

    const serverError = new Promise<never>((_resolve, reject) => {
      server.on("connection", (socket, request) => {
        try {
          expect(request.url).toBe("/ws/node/test-node");
          const reassembler = new FrameReassembler();
          socket.on("message", (data) => {
            void (async () => {
              const frame = await reassembler.push(JSON.parse(data.toString()));
              if (frame?.type === "hello") await sendFrame(socket, { type: "auth_challenge", nonce, expiresAtMs: Date.now() + 15_000 });
              if (frame?.type === "auth_response") {
                signed = await verifyChallengeNonce(keys.publicKey, nonce, frame.signature);
                if (!signed) throw new Error("Signature did not verify");
                await sendFrame(socket, { type: "auth_ok", deviceId: "test-node", sessionId: "test-session" });
              }
            })().catch(reject);
          });
        } catch (error) {
          reject(error);
        }
      });
    });

    let onAuthenticated: () => void = () => undefined;
    const authenticated = new Promise<void>((resolve) => { onAuthenticated = resolve; });
    const client = new NodeWsClient(config, { frame: () => undefined, authenticated: onAuthenticated });
    const running = client.run(controller.signal);

    try {
      await Promise.race([serverError, authenticated]);
      expect(signed).toBe(true);
    } finally {
      controller.abort();
      await running;
      await close();
    }
  });

  test("reconnects cleanly after an authenticated connection drops", async () => {
    const { server, port, close } = await startServer();
    const { config } = await createNodeCredentials(port);
    const controller = new AbortController();
    let connections = 0;

    server.on("connection", (socket) => {
      const attempt = ++connections;
      const reassembler = new FrameReassembler();
      socket.on("message", (data) => {
        const text = data.toString();
        if (text === WS_KEEPALIVE_PING) {
          socket.send(WS_KEEPALIVE_PONG);
          return;
        }
        void (async () => {
          const frame = await reassembler.push(JSON.parse(text));
          if (frame?.type === "hello") {
            await sendFrame(socket, { type: "auth_challenge", nonce: `nonce-${attempt}`, expiresAtMs: Date.now() + 15_000 });
          } else if (frame?.type === "auth_response") {
            await sendFrame(socket, { type: "auth_ok", deviceId: "test-node", sessionId: `session-${attempt}` });
            if (attempt === 1) setTimeout(() => socket.close(1012, "restart"), 15);
          }
        })().catch(() => undefined);
      });
    });

    let authCount = 0;
    let resolveSecondAuth: () => void = () => undefined;
    const secondAuth = new Promise<void>((resolve) => { resolveSecondAuth = resolve; });
    const client = new NodeWsClient(config, {
      reconnectInitialMs: 25,
      frame: () => undefined,
      authenticated: () => {
        authCount++;
        if (authCount === 2) resolveSecondAuth();
      },
    });
    const running = client.run(controller.signal);

    try {
      await secondAuth;
      expect(connections).toBeGreaterThanOrEqual(2);
      expect(authCount).toBe(2);
    } finally {
      controller.abort();
      await running;
      await close();
    }
  });

  test("rejects expired auth challenges and malformed auth frames before retrying", async () => {
    const { server, port, close } = await startServer();
    const { config } = await createNodeCredentials(port);
    const controller = new AbortController();
    const logs: string[] = [];
    let attempt = 0;

    server.on("connection", (socket) => {
      const current = ++attempt;
      const reassembler = new FrameReassembler();
      socket.on("message", (data) => {
        void (async () => {
          const frame = await reassembler.push(JSON.parse(data.toString()));
          if (frame?.type === "hello") {
            if (current === 1) {
              // Expired challenge TTL
              await sendFrame(socket, { type: "auth_challenge", nonce: "stale", expiresAtMs: Date.now() - 1000 });
            } else if (current === 2) {
              // Unexpected frame during initial auth phase
              await sendFrame(socket, { type: "auth_ok", deviceId: "test-node", sessionId: "premature" });
            } else {
              await sendFrame(socket, { type: "auth_challenge", nonce: "fresh", expiresAtMs: Date.now() + 15_000 });
            }
          } else if (frame?.type === "auth_response") {
            await sendFrame(socket, { type: "auth_ok", deviceId: "test-node", sessionId: "ok" });
          }
        })().catch(() => undefined);
      });
    });

    let resolveAuth: () => void = () => undefined;
    const authenticated = new Promise<void>((resolve) => { resolveAuth = resolve; });
    const client = new NodeWsClient(config, {
      reconnectInitialMs: 15,
      log: (msg) => { logs.push(msg); },
      frame: () => undefined,
      authenticated: resolveAuth,
    });
    const running = client.run(controller.signal);

    try {
      await authenticated;
      expect(logs.some((l) => l.includes("Device authentication challenge expired"))).toBe(true);
      expect(logs.some((l) => l.includes("Unexpected device authentication frame"))).toBe(true);
    } finally {
      controller.abort();
      await running;
      await close();
    }
  });

  test("terminates and reconnects when keepalive pong times out", async () => {
    const { server, port, close } = await startServer();
    const { config } = await createNodeCredentials(port);
    const controller = new AbortController();
    let sawPing = false;
    let connections = 0;

    server.on("connection", (socket) => {
      const current = ++connections;
      const reassembler = new FrameReassembler();
      socket.on("message", (data) => {
        const text = data.toString();
        if (text === WS_KEEPALIVE_PING) {
          sawPing = true;
          // Deliberately withhold pong on the first connection so liveness times out.
          if (current > 1) socket.send(WS_KEEPALIVE_PONG);
          return;
        }
        void (async () => {
          const frame = await reassembler.push(JSON.parse(text));
          if (frame?.type === "hello") {
            await sendFrame(socket, { type: "auth_challenge", nonce: `hb-${current}`, expiresAtMs: Date.now() + 15_000 });
          } else if (frame?.type === "auth_response") {
            await sendFrame(socket, { type: "auth_ok", deviceId: "test-node", sessionId: `hb-session-${current}` });
          }
        })().catch(() => undefined);
      });
    });

    let authCount = 0;
    let resolveReconnect: () => void = () => undefined;
    const reconnected = new Promise<void>((resolve) => { resolveReconnect = resolve; });
    const client = new NodeWsClient(config, {
      heartbeatIntervalMs: 30,
      livenessTimeoutMs: 70,
      reconnectInitialMs: 20,
      frame: () => undefined,
      authenticated: () => {
        authCount++;
        if (authCount === 2) resolveReconnect();
      },
    });
    const running = client.run(controller.signal);

    try {
      await reconnected;
      expect(sawPing).toBe(true);
      expect(authCount).toBe(2);
    } finally {
      controller.abort();
      await running;
      await close();
    }
  });
});
