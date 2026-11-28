import { demoHardware } from "@cloud-weave/protocol/demo";
import type { DeviceHardwareState, InferenceDelta } from "@cloud-weave/protocol";
import {
  BrowserPlugin,
  browserClickInputSchema,
  browserEmptyInputSchema,
  parseBrowserNavigateUrl,
} from "./plugins/browser.js";
import {
  DesktopPlugin,
  desktopCaptureInputSchema,
  desktopClickInputSchema,
  desktopTypeInputSchema,
  idleGuard,
} from "./plugins/desktop.js";
import type { DesktopInputGuard } from "./plugins/desktop.js";
import { FileSystemPlugin } from "./plugins/fs.js";
import { LocalInferencePlugin } from "./plugins/inference.js";
import type { InferenceRequestFrame } from "./plugins/inference.js";
import { McpBridge, mcpCallToolInputSchema, mcpServerInputSchema } from "./plugins/mcp-bridge.js";
import {
  execRunInputSchema,
  headlessCliInputSchema,
  runHeadlessCli,
  runProcess,
  runShell,
} from "./plugins/process.js";
import type { CommandRunner } from "./plugins/process.js";
import { probeHardware } from "./telemetry.js";

const MOCK_PNG_BASE64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aK1sAAAAASUVORK5CYII=";

export interface ToolExecutionContext {
  readonly signal: AbortSignal;
  readonly onChunk: (chunk: string) => void;
}

export interface NodeRuntime {
  invokeTool(name: string, args: unknown, context: ToolExecutionContext): Promise<unknown>;
  streamInference(frame: InferenceRequestFrame, signal: AbortSignal): AsyncIterable<InferenceDelta>;
  probeHardware(): Promise<DeviceHardwareState>;
  close(): Promise<void>;
}

type ToolHandler = (args: unknown, context: ToolExecutionContext) => Promise<unknown>;

export interface LiveRuntimeOptions {
  root: string;
  platform?: NodeJS.Platform;
  signal: AbortSignal;
  inference?: LocalInferencePlugin;
  guard?: DesktopInputGuard;
  browser?: BrowserPlugin;
  desktop?: DesktopPlugin;
  mcp?: McpBridge;
  runner?: CommandRunner;
}

export async function createLiveRuntime(options: LiveRuntimeOptions): Promise<NodeRuntime> {
  const platform = options.platform ?? process.platform;
  const runner = options.runner ?? runProcess;
  const fileSystem = await FileSystemPlugin.create(options.root);
  const guard = options.guard ?? idleGuard(platform, options.signal, runner);
  const desktop = options.desktop ?? new DesktopPlugin(guard, platform, runner);
  const browser = options.browser ?? new BrowserPlugin();
  const inference = options.inference ?? new LocalInferencePlugin(undefined, fetch, runner);
  const mcp = options.mcp ?? new McpBridge(fileSystem.root);

  const handlers: Readonly<Record<string, ToolHandler>> = {
    "fs.read": (args, { signal }) => fileSystem.invoke("fs.read", args, signal),
    "fs.write": (args, { signal }) => fileSystem.invoke("fs.write", args, signal),
    "fs.list": (args, { signal }) => fileSystem.invoke("fs.list", args, signal),
    "fs.stat": (args, { signal }) => fileSystem.invoke("fs.stat", args, signal),
    "exec.run": (args, { signal, onChunk }) => runShell(args, fileSystem.root, signal, onChunk, runner),
    "browser.navigate": (args, { signal }) => browser.invoke("browser.navigate", args, signal),
    "browser.snapshot": (args, { signal }) => browser.invoke("browser.snapshot", args, signal),
    "browser.screenshot": (args, { signal }) => browser.invoke("browser.screenshot", args, signal),
    "browser.click": (args, { signal }) => browser.invoke("browser.click", args, signal),
    "desktop.capture": (args, { signal }) => desktop.invoke("desktop.capture", args, signal),
    "desktop.click": (args, { signal }) => desktop.invoke("desktop.click", args, signal),
    "desktop.type": (args, { signal }) => desktop.invoke("desktop.type", args, signal),
    "mcp.list_tools": (args, { signal }) => mcp.invoke("mcp.list_tools", args, signal),
    "mcp.call_tool": (args, { signal }) => mcp.invoke("mcp.call_tool", args, signal),
    "cli.gemini": (args, { signal, onChunk }) => runHeadlessCli("gemini", args, fileSystem.root, signal, onChunk, runner),
    "cli.codex": (args, { signal, onChunk }) => runHeadlessCli("codex", args, fileSystem.root, signal, onChunk, runner),
  };

  return {
    async invokeTool(name, args, context) {
      context.signal.throwIfAborted();
      const handler = Object.hasOwn(handlers, name) ? handlers[name] : undefined;
      if (!handler) throw new Error("Unknown device tool");
      return handler(args, context);
    },
    streamInference(frame, signal) {
      return inference.stream(frame, fileSystem.root, signal);
    },
    probeHardware() {
      return probeHardware(inference, guard, { platform, run: runner });
    },
    async close() {
      await browser.close();
    },
  };
}

export interface MockRuntimeOptions {
  deviceId: string;
  root: string;
}

export async function createMockRuntime(options: MockRuntimeOptions): Promise<NodeRuntime> {
  const fileSystem = await FileSystemPlugin.create(options.root);
  let mockUrl = "about:blank";

  const handlers: Readonly<Record<string, ToolHandler>> = {
    "fs.read": (args, { signal }) => fileSystem.invoke("fs.read", args, signal),
    "fs.write": (args, { signal }) => fileSystem.invoke("fs.write", args, signal),
    "fs.list": (args, { signal }) => fileSystem.invoke("fs.list", args, signal),
    "fs.stat": (args, { signal }) => fileSystem.invoke("fs.stat", args, signal),
    "exec.run": async (args, { onChunk }) => {
      execRunInputSchema.parse(args);
      onChunk("Mock shell output\n");
      return { exitCode: 0, stdout: "Mock shell output\n", stderr: "" };
    },
    "browser.navigate": async (args) => {
      const url = parseBrowserNavigateUrl(args);
      mockUrl = url;
      return { url, title: "Mock page" };
    },
    "browser.snapshot": async (args) => {
      browserEmptyInputSchema.parse(args);
      return { url: mockUrl, snapshot: "- heading: Mock page" };
    },
    "browser.screenshot": async (args) => {
      browserEmptyInputSchema.parse(args);
      return { mimeType: "image/png", base64: MOCK_PNG_BASE64 };
    },
    "browser.click": async (args) => {
      const { selector } = browserClickInputSchema.parse(args);
      return { clicked: selector };
    },
    "desktop.capture": async (args) => {
      desktopCaptureInputSchema.parse(args);
      return { mimeType: "image/png", base64: MOCK_PNG_BASE64 };
    },
    "desktop.click": async (args) => {
      const { x, y } = desktopClickInputSchema.parse(args);
      return { clicked: true, x, y };
    },
    "desktop.type": async (args) => {
      const { text } = desktopTypeInputSchema.parse(args);
      return { typed: text.length };
    },
    "mcp.list_tools": async (args) => {
      mcpServerInputSchema.parse(args);
      return { tools: [{ name: "ping", inputSchema: { type: "object" } }] };
    },
    "mcp.call_tool": async (args) => {
      mcpCallToolInputSchema.parse(args);
      return { content: [{ type: "text", text: "mock MCP result" }] };
    },
    "cli.gemini": async (args, { onChunk }) => {
      headlessCliInputSchema.parse(args);
      const text = "Mock gemini response";
      onChunk(text);
      return { text };
    },
    "cli.codex": async (args, { onChunk }) => {
      headlessCliInputSchema.parse(args);
      const text = "Mock codex response";
      onChunk(text);
      return { text };
    },
  };

  return {
    async invokeTool(name, args, context) {
      context.signal.throwIfAborted();
      const handler = Object.hasOwn(handlers, name) ? handlers[name] : undefined;
      if (!handler) throw new Error("Unknown device tool");
      return handler(args, context);
    },
    async *streamInference(frame, signal) {
      signal.throwIfAborted();
      yield { type: "thought", delta: "Checking the mock node model." };
      yield { type: "text", delta: "Mock " };
      yield { type: "text", delta: `${frame.model} completion.` };
      yield { type: "usage", tokensIn: frame.messages.length, tokensOut: 5 };
      yield { type: "done" };
    },
    async probeHardware() {
      return demoHardware(options.deviceId);
    },
    async close() {},
  };
}
