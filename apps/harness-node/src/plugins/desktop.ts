import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { z } from "zod";
import { runProcess } from "./process.js";
import type { CommandRunner } from "./process.js";

const quietMs = 4000;
const screenshotLimit = 640_000;
const windowsInput = `
using System;
using System.Runtime.InteropServices;
public static class CloudWeaveInput {
  [StructLayout(LayoutKind.Sequential)]
  public struct LastInput { public uint Size; public uint Tick; }
  [DllImport("user32.dll")] public static extern bool GetLastInputInfo(ref LastInput info);
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint flags, uint dx, uint dy, uint data, UIntPtr extra);
  public static uint Idle() {
    var info = new LastInput { Size = (uint)Marshal.SizeOf(typeof(LastInput)) };
    if (!GetLastInputInfo(ref info)) throw new InvalidOperationException();
    return unchecked((uint)Environment.TickCount - info.Tick);
  }
}
`;

export const desktopCaptureInputSchema = z.strictObject({});
const coordinateSchema = z.number().int().min(0).max(65_535);
export const desktopClickInputSchema = z.strictObject({ x: coordinateSchema, y: coordinateSchema });
export const desktopTypeInputSchema = z.strictObject({ text: z.string().max(4000) });

type Probe = () => Promise<number | null>;

export class DesktopInputGuard {
  private activityAt = Date.now();
  private monitoring = false;
  private readonly observers = new Set<() => void>();

  constructor(private readonly probe: Probe, private readonly now = Date.now, private readonly minimumIdleMs = quietMs) {
    this.activityAt = now();
  }

  setMonitoring(active: boolean) {
    this.monitoring = active;
    if (active) this.activity();
    else for (const observer of this.observers) observer();
  }

  activity() {
    this.activityAt = this.now();
    for (const observer of this.observers) observer();
  }

  onActivity(observer: () => void) {
    this.observers.add(observer);
    return () => this.observers.delete(observer);
  }

  async status() {
    const reported = await this.probe().catch(() => null);
    const desktopInputIdleMs = reported ?? (this.monitoring ? Math.max(0, this.now() - this.activityAt) : 0);
    return { desktopInputIdleMs, autoSuspended: desktopInputIdleMs < this.minimumIdleMs };
  }

  async requireIdle() {
    if ((await this.status()).autoSuspended) throw new Error("Desktop auto-suspended due to local input or unavailable idle telemetry");
  }
}

export function idleGuard(platform: NodeJS.Platform, signal: AbortSignal, runner: CommandRunner = runProcess): DesktopInputGuard {
  const guard = new DesktopInputGuard(async () => {
    if (platform === "darwin") {
      const result = await runner("ioreg", ["-c", "IOHIDSystem"], { timeoutMs: 2000 });
      const ns = /"HIDIdleTime"\s*=\s*(\d+)/.exec(result.stdout.toString())?.[1];
      return ns ? Number(ns) / 1_000_000 : null;
    }
    if (platform === "win32") {
      const result = await powershell(`[CloudWeaveInput]::Idle()`, signal, runner, true);
      return result.code === 0 ? z.coerce.number().nonnegative().parse(result.stdout.toString().trim()) : null;
    }
    if (platform === "linux" && !process.env.WAYLAND_DISPLAY && process.env.DISPLAY) {
      const result = await runner("xprintidle", [], { timeoutMs: 2000 });
      return result.code === 0 ? z.coerce.number().nonnegative().parse(result.stdout.toString().trim()) : null;
    }
    return null;
  });
  if (platform === "linux" && process.env.WAYLAND_DISPLAY) {
    const child = spawn("stdbuf", ["-oL", "libinput", "debug-events"], { signal, stdio: ["ignore", "pipe", "ignore"] });
    const devices = new Set<string>();
    createInterface({ input: child.stdout }).on("line", (line) => {
      const event = /\b(event\d+)\s+([A-Z_]+)/.exec(line);
      if (!event?.[1] || !event[2]) return;
      const [, device, type] = event;
      if (type === "DEVICE_ADDED" && !/ydotool|virtual/i.test(line) && /cap:[^ ]*[kp]/i.test(line)) {
        if (!devices.size) guard.setMonitoring(true);
        devices.add(device);
      }
      if (type === "DEVICE_REMOVED" && devices.delete(device) && !devices.size) guard.setMonitoring(false);
      if (devices.has(device) && /^(KEYBOARD_|POINTER_|TOUCH_|GESTURE_|TABLET_)/.test(type)) guard.activity();
    });
    child.on("error", () => guard.setMonitoring(false));
    child.on("close", () => guard.setMonitoring(false));
  }
  return guard;
}

function powershell(script: string, signal: AbortSignal, command: CommandRunner, input = false) {
  const source = `${input ? "Add-Type -TypeDefinition @'\n" + windowsInput + "\n'@\n" : ""}${script}`;
  return command(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(source, "utf16le").toString("base64")],
    { signal, maxBytes: screenshotLimit, timeoutMs: 10_000 },
  );
}

export class DesktopPlugin {
  constructor(
    private readonly guard: DesktopInputGuard,
    private readonly platform: NodeJS.Platform = process.platform,
    private readonly command: CommandRunner = runProcess,
  ) {}

  private async checked(command: string, args: string[], signal: AbortSignal, maxBytes?: number) {
    const result = await this.command(command, args, { signal, maxBytes, timeoutMs: 10_000 });
    if (result.code) throw new Error(`${command} exited with code ${result.code}`);
    return result.stdout;
  }

  async invoke(name: string, input: unknown, signal: AbortSignal): Promise<unknown> {
    await this.guard.requireIdle();
    const interruption = new AbortController();
    const suspend = () => interruption.abort(new Error("Desktop auto-suspended due to local input"));
    const unsubscribe = this.guard.onActivity(suspend);
    let probing = false;
    const watch = setInterval(() => {
      if (probing) return;
      probing = true;
      void this.guard.status().then(({ autoSuspended }) => { if (autoSuspended) suspend(); }).finally(() => { probing = false; });
    }, 1000);
    try {
      const permission = AbortSignal.any([signal, interruption.signal]);
      permission.throwIfAborted();
      return await this.perform(name, input, permission);
    } finally {
      clearInterval(watch);
      unsubscribe();
    }
  }

  private async perform(name: string, input: unknown, signal: AbortSignal): Promise<unknown> {
    switch (name) {
      case "desktop.capture": {
        desktopCaptureInputSchema.parse(input);
        let image: Buffer;
        if (this.platform === "linux") {
          image = await this.checked("grim", ["-t", "jpeg", "-s", "0.5", "-"], signal, screenshotLimit);
        } else if (this.platform === "darwin") {
          const directory = await mkdtemp(join(tmpdir(), "cloud-weave-desktop-"));
          try {
            const path = join(directory, "desktop.jpg");
            await this.checked("screencapture", ["-x", "-t", "jpg", path], signal);
            image = await readFile(path);
          } finally {
            await rm(directory, { recursive: true, force: true });
          }
        } else if (this.platform === "win32") {
          const result = await powershell(`Add-Type -AssemblyName System.Windows.Forms,System.Drawing
            $r=[Windows.Forms.Screen]::PrimaryScreen.Bounds
            $b=[Drawing.Bitmap]::new($r.Width,$r.Height); $g=[Drawing.Graphics]::FromImage($b)
            $g.CopyFromScreen($r.Location,[Drawing.Point]::Empty,$r.Size)
            $scaled=[Drawing.Bitmap]::new($b,[int]($r.Width/2),[int]($r.Height/2))
            $s=[IO.MemoryStream]::new(); $scaled.Save($s,[Drawing.Imaging.ImageFormat]::Jpeg)
            [Convert]::ToBase64String($s.ToArray())`, signal, this.command);
          if (result.code) throw new Error("Windows desktop capture failed");
          image = Buffer.from(result.stdout.toString().trim(), "base64");
        } else throw new Error("No desktop adapter for this platform");
        if (!image.length || image.length > screenshotLimit) throw new Error("Invalid desktop screenshot size");
        return { mimeType: "image/jpeg", base64: image.toString("base64") };
      }
      case "desktop.click": {
        const { x, y } = desktopClickInputSchema.parse(input);
        if (this.platform === "linux") {
          await this.checked("ydotool", ["mousemove", "--absolute", "-x", String(x), "-y", String(y)], signal);
          await this.guard.requireIdle();
          await this.checked("ydotool", ["click", "0xC0"], signal);
        } else if (this.platform === "darwin") {
          await this.checked("osascript", ["-e", `tell application "System Events" to click at {${x}, ${y}}`], signal);
        } else if (this.platform === "win32") {
          const result = await powershell(`[CloudWeaveInput]::SetCursorPos(${x},${y}) | Out-Null
            [CloudWeaveInput]::mouse_event(2,0,0,0,[UIntPtr]::Zero)
            [CloudWeaveInput]::mouse_event(4,0,0,0,[UIntPtr]::Zero)`, signal, this.command, true);
          if (result.code) throw new Error("Windows desktop click failed");
        } else throw new Error("No desktop adapter for this platform");
        return { clicked: true, x, y };
      }
      case "desktop.type": {
        const { text } = desktopTypeInputSchema.parse(input);
        if (this.platform === "linux") await this.checked("ydotool", ["type", "--", text], signal);
        else if (this.platform === "darwin") await this.checked("osascript", ["-e",
          'on run argv\n tell application "System Events" to keystroke item 1 of argv\nend run', "--", text], signal);
        else if (this.platform === "win32") {
          const encoded = Buffer.from(text).toString("base64");
          const result = await powershell(`Add-Type -AssemblyName System.Windows.Forms
            $text=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${encoded}'))
            foreach($key in $text.ToCharArray()) {
              if ('+^%~(){}[]'.Contains([string]$key)) { [Windows.Forms.SendKeys]::SendWait('{' + $key + '}') }
              else { [Windows.Forms.SendKeys]::SendWait([string]$key) }
            }`, signal, this.command);
          if (result.code) throw new Error("Windows text input failed");
        } else throw new Error("No desktop adapter for this platform");
        return { typed: text.length };
      }
      default:
        throw new Error("Unknown desktop tool");
    }
  }
}
