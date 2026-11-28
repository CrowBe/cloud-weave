import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { z } from "zod";

const serverSchema = z.object({ command: z.string().min(1), args: z.array(z.string()).default([]) });
export const mcpServerInputSchema = z.strictObject({ server: z.string().min(1) });
export const mcpCallToolInputSchema = mcpServerInputSchema.extend({
  name: z.string().min(1),
  arguments: z.record(z.string(), z.json()),
});
const responseSchema = z.object({
  jsonrpc: z.literal("2.0"),
  id: z.number().optional(),
  result: z.json().optional(),
  error: z.object({ message: z.string() }).optional(),
});
const initResult = z.object({
  protocolVersion: z.enum(["2024-11-05", "2025-03-26", "2025-06-18", "2025-11-25"]),
});

type JsonValue = z.infer<ReturnType<typeof z.json>>;

export class McpBridge {
  constructor(
    private readonly cwd: string,
    private readonly env: NodeJS.ProcessEnv = process.env,
  ) {}

  invoke(name: string, input: unknown, signal: AbortSignal): Promise<JsonValue> {
    return invokeMcp(name, input, this.cwd, signal, this.env);
  }
}

export async function invokeMcp(
  name: string,
  input: unknown,
  cwd: string,
  signal: AbortSignal,
  env: NodeJS.ProcessEnv = process.env,
): Promise<JsonValue> {
  if (name !== "mcp.list_tools" && name !== "mcp.call_tool") {
    throw new Error("Unknown MCP tool");
  }
  const invocation = name === "mcp.call_tool" ? mcpCallToolInputSchema.parse(input) : undefined;
  const parsed = invocation ?? mcpServerInputSchema.parse(input);
  const servers = z.record(z.string(), serverSchema).parse(JSON.parse(env.CLOUD_WEAVE_MCP_SERVERS ?? "{}"));
  const server = Object.hasOwn(servers, parsed.server) ? servers[parsed.server] : undefined;
  if (!server) throw new Error("MCP server is not configured locally");

  const timeout = AbortSignal.any([signal, AbortSignal.timeout(20_000)]);
  return new Promise<JsonValue>((resolve, reject) => {
    const child = spawn(server.command, server.args, { cwd, stdio: ["pipe", "pipe", "ignore"], signal: timeout, windowsHide: true });
    const lines = createInterface({ input: child.stdout });
    const send = (method: string, params?: object, id?: number) => {
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params, id }) + "\n");
    };
    let complete = false;
    const finish = (error?: Error, result?: JsonValue) => {
      if (complete) return;
      complete = true;
      lines.close();
      child.stdin.end();
      if (child.exitCode === null) child.kill();
      if (error) reject(error);
      else resolve(result ?? null);
    };
    child.on("error", finish);
    child.stdin.on("error", finish);
    child.on("close", () => finish(new Error("MCP stdio transport closed")));
    lines.on("line", (line) => {
      try {
        if (line.length > 400_000) throw new Error("MCP response exceeded the size limit");
        const reply = responseSchema.safeParse(JSON.parse(line));
        if (!reply.success || reply.data.id === undefined) return;
        if (reply.data.error) throw new Error(reply.data.error.message);
        if (reply.data.id === 1) {
          initResult.parse(reply.data.result);
          send("notifications/initialized");
          if (invocation) send("tools/call", { name: invocation.name, arguments: invocation.arguments }, 2);
          else send("tools/list", {}, 2);
        } else if (reply.data.id === 2) {
          finish(undefined, reply.data.result);
        }
      } catch (error) {
        finish(error instanceof Error ? error : new Error("Invalid MCP response"));
      }
    });
    send("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "cloud-weave-harness", version: "0.1.0" },
    }, 1);
  });
}
