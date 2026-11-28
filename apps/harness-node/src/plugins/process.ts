import { spawn } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import { z } from "zod";

export const outputLimit = 256 * 1024;

export interface RunProcessOptions {
  cwd?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
  onChunk?: (text: string) => void;
  shell?: boolean;
  maxBytes?: number;
  checkExit?: boolean;
}

export interface ProcessResult {
  code: number;
  stdout: Buffer;
  stderr: string;
}

export type CommandRunner = (command: string, args: string[], options?: RunProcessOptions) => Promise<ProcessResult>;

export const execRunInputSchema = z.strictObject({
  command: z.string().min(1).max(16_000),
});

export const headlessCliInputSchema = z.strictObject({
  prompt: z.string().min(1).max(65_536),
});

export function runProcess(command: string, args: string[], options: RunProcessOptions = {}): Promise<ProcessResult> {
  if (options.signal?.aborted) {
    return Promise.reject(options.signal.reason ?? new Error("Process aborted"));
  }
  const timeout = AbortSignal.timeout(options.timeoutMs ?? 25_000);
  const signal = options.signal ? AbortSignal.any([timeout, options.signal]) : timeout;
  const maxBytes = options.maxBytes ?? outputLimit;

  return new Promise<ProcessResult>((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      signal,
      shell: options.shell,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    const output: Buffer[] = [];
    const errors: Buffer[] = [];
    const stdoutDecoder = new StringDecoder("utf8");
    const stderrDecoder = new StringDecoder("utf8");
    let length = 0;
    let settled = false;

    const fail = (error: unknown) => {
      if (settled) return;
      settled = true;
      reject(error);
    };

    const consume = (parts: Buffer[], decoder: StringDecoder, chunk: Buffer) => {
      if (settled) return;
      length += chunk.length;
      if (length > maxBytes) {
        child.kill("SIGKILL");
        fail(new Error("Process output exceeded the size limit"));
        return;
      }
      parts.push(chunk);
      if (options.onChunk) {
        const text = decoder.write(chunk);
        if (text) options.onChunk(text);
      }
    };

    child.stdout.on("data", (chunk: Buffer) => consume(output, stdoutDecoder, chunk));
    child.stderr.on("data", (chunk: Buffer) => consume(errors, stderrDecoder, chunk));
    child.on("error", (error) => {
      if (signal.aborted && child.exitCode === null) child.kill("SIGKILL");
      fail(error);
    });
    child.on("close", (code) => {
      if (settled) return;
      if (options.onChunk) {
        const stdoutTail = stdoutDecoder.end();
        if (stdoutTail) options.onChunk(stdoutTail);
        const stderrTail = stderrDecoder.end();
        if (stderrTail) options.onChunk(stderrTail);
      }
      const exitCode = code ?? -1;
      if (options.checkExit && exitCode !== 0) {
        fail(new Error(`${command} exited with code ${exitCode}`));
        return;
      }
      settled = true;
      resolve({ code: exitCode, stdout: Buffer.concat(output), stderr: Buffer.concat(errors).toString("utf8") });
    });
  });
}

export async function runShell(
  input: unknown,
  cwd: string,
  signal: AbortSignal,
  onChunk?: (chunk: string) => void,
  runner: CommandRunner = runProcess,
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const { command } = execRunInputSchema.parse(input);
  const result = await runner(command, [], { cwd, signal, shell: true, onChunk });
  return { exitCode: result.code, stdout: result.stdout.toString("utf8"), stderr: result.stderr };
}

export async function runHeadlessCli(
  cli: "gemini" | "codex",
  input: unknown,
  cwd: string,
  signal: AbortSignal,
  onChunk?: (chunk: string) => void,
  runner: CommandRunner = runProcess,
): Promise<{ text: string }> {
  const { prompt } = headlessCliInputSchema.parse(input);
  const args = cli === "gemini"
    ? ["--approval-mode", "plan", "--prompt", prompt]
    : ["exec", "--skip-git-repo-check", "--sandbox", "read-only", "--", prompt];
  const result = await runner(cli, args, { cwd, signal, timeoutMs: 100_000, checkExit: true, onChunk });
  return { text: result.stdout.toString("utf8") };
}
