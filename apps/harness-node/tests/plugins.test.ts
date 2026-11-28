import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { InferenceDelta, ToolDescriptor, WsFrame } from "@cloud-weave/protocol";
import { demoHardware } from "@cloud-weave/protocol/demo";
import { expect, test, vi } from "vitest";
import { DesktopInputGuard, DesktopPlugin } from "../src/plugins/desktop.js";
import { FileSystemPlugin } from "../src/plugins/fs.js";
import { LocalInferencePlugin } from "../src/plugins/inference.js";
import { McpBridge } from "../src/plugins/mcp-bridge.js";
import { runHeadlessCli, runProcess } from "../src/plugins/process.js";
import type { CommandRunner } from "../src/plugins/process.js";
import { createLiveRuntime, createMockRuntime } from "../src/runtime.js";

test("reads and writes inside a canonical root and blocks traversal and out-of-root symlinks", async () => {
  const temporary = await mkdtemp(join(tmpdir(), "cw-fs-test-"));
  try {
    const root = join(temporary, "root");
    await mkdir(root);
    await mkdir(join(temporary, "outside"));
    const outside = join(temporary, "outside", "secret.txt");
    await writeFile(outside, "keep");
    await symlink(join(temporary, "outside"), join(root, "escape"), "dir");
    await symlink(outside, join(root, "escape.txt"), "file");
    const plugin = await FileSystemPlugin.create(root);
    await plugin.invoke("fs.write", { path: "file.txt", content: "Testing Cloud Weave" });
    await plugin.invoke("fs.write", { path: "file.txt", content: "shorter" });
    await expect(plugin.invoke("fs.read", { path: "./file.txt" })).resolves.toEqual({ content: "shorter", bytesRead: 7 });
    await expect(plugin.invoke("fs.stat", { path: "file.txt" })).resolves.toMatchObject({ size: 7, directory: false });
    await expect(plugin.invoke("fs.list", { path: "." })).resolves.toEqual(expect.arrayContaining([expect.objectContaining({ name: "file.txt" })]));
    await expect(plugin.invoke("fs.read", { path: "../outside/secret.txt" })).rejects.toThrow("outside the allowed root");
    await expect(plugin.invoke("fs.read", { path: "escape.txt" })).rejects.toThrow("outside the allowed root");
    await expect(plugin.invoke("fs.write", { path: "escape/file.txt", content: "new" })).rejects.toThrow("outside the allowed root");
    expect(await readFile(outside, "utf8")).toBe("keep");
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
});

test("routes Hyprland capture and input through grim and ydotool, and suspends on local activity", async () => {
  let now = 0;
  const guard = new DesktopInputGuard(async () => null, () => now);
  const command = vi.fn(async () => ({ code: 0, stdout: Buffer.from("mock-jpeg"), stderr: "" }));
  const plugin = new DesktopPlugin(guard, "linux", command);
  const signal = new AbortController().signal;
  await expect(plugin.invoke("desktop.capture", {}, signal)).rejects.toThrow("auto-suspended");
  guard.setMonitoring(true);
  now += 5000;
  await expect(plugin.invoke("desktop.capture", {}, signal)).resolves.toMatchObject({ mimeType: "image/jpeg" });
  expect(command).toHaveBeenCalledWith("grim", ["-t", "jpeg", "-s", "0.5", "-"], expect.objectContaining({ signal: expect.any(AbortSignal) }));
  await expect(plugin.invoke("desktop.click", { x: 10, y: 20 }, signal)).resolves.toMatchObject({ clicked: true });
  expect(command).toHaveBeenCalledWith("ydotool", ["click", "0xC0"], expect.objectContaining({ signal: expect.any(AbortSignal) }));
  guard.activity();
  await expect(plugin.invoke("desktop.type", { text: "hello" }, signal)).rejects.toThrow("auto-suspended");
  expect(command).toHaveBeenCalledTimes(3);
});

test("aborts an active desktop command when physical input resumes", async () => {
  const guard = new DesktopInputGuard(async () => 10_000);
  const plugin = new DesktopPlugin(guard, "linux", async (_bin, _args, options) => {
    guard.activity();
    options?.signal?.throwIfAborted();
    throw new Error("Desktop command should have been cancelled");
  });
  await expect(plugin.invoke("desktop.type", { text: "hello" }, new AbortController().signal)).rejects.toThrow("auto-suspended");
});

test("probes Ollama, lists loadedModels via /api/ps, and maps wire tool names via createWireToolCodec", async () => {
  const request = vi.fn(async (url: string, init?: RequestInit) => {
    if (url.endsWith("/models")) return Response.json({ data: [{ id: "qwen2.5:7b" }] });
    if (url.endsWith("/api/ps")) {
      return Response.json({
        models: [
          { name: "qwen2.5:7b", size_vram: 5_000_000_000 },
          { name: "embed:cpu", size_vram: 0 },
        ],
      });
    }
    const body = JSON.parse(String(init?.body)) as { tools?: Array<{ function: { name: string } }> };
    expect(body.tools?.[0]?.function.name).toBe("cw_tool_0");
    return new Response([
      'data: {"choices":[{"delta":{"reasoning_content":"checking"}}]}',
      'data: {"choices":[{"delta":{"content":"answer"}}]}',
      "data: " + JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: "call", function: { name: "cw_tool_0", arguments: '{"p":' } }] } }] }),
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"1}"}}]}}]}',
      'data: {"usage":{"prompt_tokens":8,"completion_tokens":2}}',
      "data: [DONE]",
    ].join("\n\n") + "\n\n");
  });

  const plugin = new LocalInferencePlugin([{ kind: "ollama", url: "http://127.0.0.1:11434/v1" }], request as typeof fetch);
  await expect(plugin.probe()).resolves.toEqual(["qwen2.5:7b"]);
  await expect(plugin.loadedModels()).resolves.toEqual(["qwen2.5:7b"]);
  expect(request).toHaveBeenCalledWith("http://127.0.0.1:11434/v1/models", expect.objectContaining({ redirect: "error" }));
  expect(request).toHaveBeenCalledWith("http://127.0.0.1:11434/api/ps", expect.objectContaining({ redirect: "error" }));

  const tools: ToolDescriptor[] = [{
    name: "fs.read",
    description: "Read a file",
    source: "device",
    riskLevel: "medium",
    inputSchema: { type: "object", properties: { path: { type: "string" } } },
  }];
  const frame: Extract<WsFrame, { type: "inference_request" }> = {
    type: "inference_request",
    streamId: "stream",
    model: "qwen2.5:7b",
    tools,
    messages: [{ role: "user", content: "hello" }],
  };
  const events: InferenceDelta[] = [];
  for await (const event of plugin.stream(frame, "/tmp", new AbortController().signal)) events.push(event);
  expect(events).toEqual([
    { type: "thought", delta: "checking" },
    { type: "text", delta: "answer" },
    { type: "usage", tokensIn: 8, tokensOut: 2 },
    { type: "tool_call", id: "call", name: "fs.read", arguments: '{"p":1}' },
    { type: "done" },
  ]);
});

test("createMockRuntime pairs real FileSystemPlugin with self-contained mock tools, inference, and demo hardware", async () => {
  const root = await mkdtemp(join(tmpdir(), "cw-mock-rt-"));
  try {
    const runtime = await createMockRuntime({ deviceId: "macbook-m4-max", root });
    const signal = new AbortController().signal;
    const chunks: string[] = [];
    const ctx = { signal, onChunk: (chunk: string) => { chunks.push(chunk); } };

    // Real filesystem operations persist on disk
    await runtime.invokeTool("fs.write", { path: "hello.txt", content: "persisted" }, ctx);
    expect(await readFile(join(root, "hello.txt"), "utf8")).toBe("persisted");
    await expect(runtime.invokeTool("fs.read", { path: "hello.txt" }, ctx)).resolves.toEqual({ content: "persisted", bytesRead: 9 });

    // Stateful mock browser with URL validation parity
    await expect(runtime.invokeTool("browser.navigate", { url: "https://example.org" }, ctx)).resolves.toMatchObject({ title: "Mock page" });
    await expect(runtime.invokeTool("browser.snapshot", {}, ctx)).resolves.toEqual({ url: "https://example.org", snapshot: "- heading: Mock page" });
    await expect(runtime.invokeTool("browser.screenshot", {}, ctx)).resolves.toMatchObject({ mimeType: "image/png" });
    await expect(runtime.invokeTool("browser.click", { selector: "#go" }, ctx)).resolves.toEqual({ clicked: "#go" });
    await expect(runtime.invokeTool("browser.navigate", { url: "file:///etc/passwd" }, ctx)).rejects.toThrow();

    // Mock desktop, exec, cli, mcp
    await expect(runtime.invokeTool("desktop.capture", {}, ctx)).resolves.toMatchObject({ mimeType: "image/png" });
    await expect(runtime.invokeTool("desktop.click", { x: 1, y: 2 }, ctx)).resolves.toEqual({ clicked: true, x: 1, y: 2 });
    await expect(runtime.invokeTool("desktop.type", { text: "abc" }, ctx)).resolves.toEqual({ typed: 3 });
    await expect(runtime.invokeTool("exec.run", { command: "ls" }, ctx)).resolves.toMatchObject({ exitCode: 0, stdout: "Mock shell output\n" });
    await expect(runtime.invokeTool("cli.gemini", { prompt: "hi" }, ctx)).resolves.toEqual({ text: "Mock gemini response" });
    await expect(runtime.invokeTool("cli.codex", { prompt: "hi" }, ctx)).resolves.toEqual({ text: "Mock codex response" });
    expect(chunks).toEqual(["Mock shell output\n", "Mock gemini response", "Mock codex response"]);
    await expect(runtime.invokeTool("mcp.list_tools", { server: "local" }, ctx)).resolves.toMatchObject({ tools: [{ name: "ping" }] });
    await expect(runtime.invokeTool("mcp.call_tool", { server: "local", name: "ping", arguments: {} }, ctx)).resolves.toMatchObject({
      content: [{ type: "text", text: "mock MCP result" }],
    });
    await expect(runtime.invokeTool("nonexistent.tool", {}, ctx)).rejects.toThrow("Unknown device tool");

    // Mock inference stream & demo hardware
    const deltas: InferenceDelta[] = [];
    for await (const delta of runtime.streamInference({
      type: "inference_request",
      streamId: "s-1",
      model: "qwen2.5:7b",
      messages: [{ role: "user", content: "ping" }],
    }, signal)) {
      deltas.push(delta);
    }
    expect(deltas.some((d) => d.type === "text" && d.delta.includes("qwen2.5:7b"))).toBe(true);
    expect(deltas.at(-1)).toEqual({ type: "done" });
    expect(await runtime.probeHardware()).toEqual(demoHardware("macbook-m4-max"));
    await runtime.close();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("createLiveRuntime dispatches exec.run, live-streaming cli.gemini/cli.codex, and real stdio mcp.* bridge", async () => {
  const root = await mkdtemp(join(tmpdir(), "cw-live-rt-"));
  try {
    // Write a tiny real Node stdio JSON-RPC MCP server script inside root
    const mcpServerScript = join(root, "mcp-server.mjs");
    await writeFile(mcpServerScript, `
      import { createInterface } from "node:readline";
      const rl = createInterface({ input: process.stdin });
      rl.on("line", (line) => {
        const msg = JSON.parse(line);
        if (msg.method === "initialize") {
          process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-06-18" } }) + "\\n");
        } else if (msg.method === "tools/list") {
          process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "echo", inputSchema: { type: "object" } }] } }) + "\\n");
        } else if (msg.method === "tools/call") {
          process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { echoed: msg.params } }) + "\\n");
        }
      });
    `);

    const mcp = new McpBridge(root, {
      CLOUD_WEAVE_MCP_SERVERS: JSON.stringify({
        local: { command: process.execPath, args: [mcpServerScript] },
      }),
    });
    const cliChunksBeforeResolve: string[] = [];
    const customRunner: CommandRunner = async (command, args, options) => {
      if (command === "gemini" || command === "codex") {
        options?.onChunk?.(`${command}:part1 `);
        cliChunksBeforeResolve.push("streamed");
        options?.onChunk?.(`${command}:part2`);
        return { code: 0, stdout: Buffer.from(`${command}:part1 ${command}:part2`), stderr: "" };
      }
      return runProcess(command, args, options);
    };
    const guard = new DesktopInputGuard(async () => 10_000);
    const controller = new AbortController();
    const runtime = await createLiveRuntime({
      root,
      platform: "linux",
      signal: controller.signal,
      guard,
      mcp,
      runner: customRunner,
    });

    try {
      // Real shell command via exec.run
      const execChunks: string[] = [];
      const execResult = await runtime.invokeTool(
        "exec.run",
        { command: `"${process.execPath}" -e "process.stdout.write('hello-exec')"` },
        { signal: controller.signal, onChunk: (c) => { execChunks.push(c); } },
      );
      expect(execResult).toEqual({ exitCode: 0, stdout: "hello-exec", stderr: "" });
      expect(execChunks.join("")).toBe("hello-exec");

      // Headless CLIs stream live chunks via onChunk
      const geminiChunks: string[] = [];
      const geminiResult = await runtime.invokeTool(
        "cli.gemini",
        { prompt: "summarize" },
        { signal: controller.signal, onChunk: (c) => { geminiChunks.push(c); } },
      );
      expect(geminiChunks).toEqual(["gemini:part1 ", "gemini:part2"]);
      expect(geminiResult).toEqual({ text: "gemini:part1 gemini:part2" });

      const codexChunks: string[] = [];
      const codexResult = await runtime.invokeTool(
        "cli.codex",
        { prompt: "explain" },
        { signal: controller.signal, onChunk: (c) => { codexChunks.push(c); } },
      );
      expect(codexChunks).toEqual(["codex:part1 ", "codex:part2"]);
      expect(codexResult).toEqual({ text: "codex:part1 codex:part2" });
      expect(cliChunksBeforeResolve).toHaveLength(2);

      // Real JSON-RPC stdio MCP bridge
      const listResult = await runtime.invokeTool(
        "mcp.list_tools",
        { server: "local" },
        { signal: controller.signal, onChunk: () => undefined },
      );
      expect(listResult).toEqual({ tools: [{ name: "echo", inputSchema: { type: "object" } }] });

      const callResult = await runtime.invokeTool(
        "mcp.call_tool",
        { server: "local", name: "echo", arguments: { msg: "ok" } },
        { signal: controller.signal, onChunk: () => undefined },
      );
      expect(callResult).toEqual({ echoed: { name: "echo", arguments: { msg: "ok" } } });
    } finally {
      await runtime.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("runProcess enforces maxBytes SIGKILL, timeout, checkExit, and live chunk streaming", async () => {
  // Live streaming before exit
  const streamed: string[] = [];
  const live = await runProcess(process.execPath, [
    "-e",
    "process.stdout.write('one'); setTimeout(() => { process.stdout.write('two'); }, 20);",
  ], { onChunk: (chunk) => { streamed.push(chunk); } });
  expect(live.code).toBe(0);
  expect(live.stdout.toString("utf8")).toBe("onetwo");
  expect(streamed.join("")).toBe("onetwo");

  // checkExit rejects non-zero exit code
  await expect(runProcess(process.execPath, ["-e", "process.exit(7)"], { checkExit: true }))
    .rejects.toThrow("exited with code 7");

  // runHeadlessCli propagates checkExit failure
  const failingRunner: CommandRunner = async (command, args, options) => runProcess(process.execPath, ["-e", "process.exit(2)"], options);
  await expect(runHeadlessCli("gemini", { prompt: "fail" }, tmpdir(), new AbortController().signal, undefined, failingRunner))
    .rejects.toThrow("exited with code 2");

  // Byte-cap SIGKILL enforcement
  await expect(runProcess(process.execPath, ["-e", "process.stdout.write('x'.repeat(2048))"], { maxBytes: 128 }))
    .rejects.toThrow("Process output exceeded the size limit");

  // Timeout enforcement
  await expect(runProcess(process.execPath, ["-e", "setTimeout(() => {}, 5000)"], { timeoutMs: 80 }))
    .rejects.toThrow();
});
