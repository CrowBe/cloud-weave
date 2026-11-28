import type { DeviceGrantScope } from "./schemas/iam.js";
import type { ToolDescriptor, ToolRiskLevel } from "./schemas/tools.js";

export type ToolOutputChannel = "terminal" | "browser";

export interface DeviceToolDefinition {
  readonly name: string;
  readonly description: string;
  readonly riskLevel: ToolRiskLevel;
  readonly scope: DeviceGrantScope;
  readonly outputChannel: ToolOutputChannel;
  readonly inputSchema: {
    readonly type: "object";
    readonly properties: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
    readonly required: readonly string[];
    readonly additionalProperties: false;
  };
}

const stringSchema = { type: "string" } as const;
const objectSchema = { type: "object" } as const;
const pathSchema = { ...stringSchema, description: "Path relative to the daemon's configured root" } as const;

function defineTool(
  name: string,
  description: string,
  riskLevel: ToolRiskLevel,
  scope: DeviceGrantScope,
  outputChannel: ToolOutputChannel,
  properties: Record<string, Record<string, unknown>>,
  required: readonly string[],
): DeviceToolDefinition {
  return {
    name,
    description,
    riskLevel,
    scope,
    outputChannel,
    inputSchema: { type: "object", properties, required, additionalProperties: false },
  };
}

export const DEVICE_TOOL_DEFINITIONS: readonly DeviceToolDefinition[] = [
  defineTool("fs.read", "Read a UTF-8 file", "medium", "device:exec", "terminal", { path: pathSchema }, ["path"]),
  defineTool("fs.write", "Write a UTF-8 file", "high", "device:exec", "terminal", { path: pathSchema, content: stringSchema }, ["path", "content"]),
  defineTool("fs.list", "List directory entries", "low", "device:exec", "terminal", { path: pathSchema }, ["path"]),
  defineTool("fs.stat", "Read file metadata", "low", "device:exec", "terminal", { path: pathSchema }, ["path"]),
  defineTool("exec.run", "Run a shell command within the configured working directory", "critical", "device:exec", "terminal", { command: stringSchema }, ["command"]),
  defineTool("browser.navigate", "Navigate the isolated browser to a URL", "medium", "device:exec", "browser", { url: stringSchema }, ["url"]),
  defineTool("browser.snapshot", "Inspect the isolated browser DOM", "low", "device:exec", "browser", {}, []),
  defineTool("browser.screenshot", "Capture the isolated browser viewport", "medium", "device:exec", "browser", {}, []),
  defineTool("browser.click", "Click a selector in the isolated browser", "high", "device:exec", "browser", { selector: stringSchema }, ["selector"]),
  defineTool("desktop.capture", "Capture the local desktop", "high", "device:admin", "terminal", {}, []),
  defineTool("desktop.click", "Click at local desktop coordinates", "critical", "device:admin", "terminal", { x: { type: "integer" }, y: { type: "integer" } }, ["x", "y"]),
  defineTool("desktop.type", "Enter text on the local desktop", "critical", "device:admin", "terminal", { text: stringSchema }, ["text"]),
  defineTool("mcp.list_tools", "List tools from a locally configured MCP server", "medium", "device:admin", "terminal", { server: stringSchema }, ["server"]),
  defineTool("mcp.call_tool", "Invoke a tool on a locally configured MCP server", "high", "device:admin", "terminal", { server: stringSchema, name: stringSchema, arguments: objectSchema }, ["server", "name", "arguments"]),
  defineTool("cli.gemini", "Run headless Gemini inference", "medium", "device:inference", "terminal", { prompt: stringSchema }, ["prompt"]),
  defineTool("cli.codex", "Run headless Codex inference", "medium", "device:inference", "terminal", { prompt: stringSchema }, ["prompt"]),
];

const definitionsByName = new Map<string, DeviceToolDefinition>(
  DEVICE_TOOL_DEFINITIONS.map((definition) => [definition.name, definition]),
);

export function deviceToolCatalog(nodeId: string): ToolDescriptor[] {
  return DEVICE_TOOL_DEFINITIONS.map(({ name, description, riskLevel, inputSchema }) => ({
    nodeId,
    name,
    description,
    riskLevel,
    source: "device",
    inputSchema,
  }));
}

/** Fail-closed device tool scope lookup; returns undefined for unknown tools. */
export function scopeForDeviceTool(name: string): DeviceGrantScope | undefined {
  return definitionsByName.get(name)?.scope;
}

export function isKnownDeviceTool(name: string): boolean {
  return definitionsByName.has(name);
}

export function outputChannelForTool(name: string): ToolOutputChannel {
  return definitionsByName.get(name)?.outputChannel ?? (name.startsWith("browser.") ? "browser" : "terminal");
}
