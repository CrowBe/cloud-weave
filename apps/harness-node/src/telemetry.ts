import { constants } from "node:fs";
import { access, readdir, readFile } from "node:fs/promises";
import { arch, availableParallelism, freemem, platform, totalmem } from "node:os";
import { delimiter, join } from "node:path";
import { DeviceHardwareStateSchema } from "@cloud-weave/protocol";
import type { DeviceGpuTelemetry, DeviceHardwareState } from "@cloud-weave/protocol";
import { z } from "zod";
import type { DesktopInputGuard } from "./plugins/desktop.js";
import type { LocalInferencePlugin } from "./plugins/inference.js";
import { runProcess } from "./plugins/process.js";
import type { CommandRunner } from "./plugins/process.js";

const mb = (bytes: number) => Math.floor(bytes / 1024 ** 2);
const trackedClis = ["codex", "gemini", "ollama", "vllm", "mlx_lm.server"] as const;

export interface ProbeHardwareOptions {
  run?: CommandRunner;
  platform?: NodeJS.Platform;
  arch?: string;
  cpuCores?: number;
  totalMemBytes?: number;
  freeMemBytes?: number;
  env?: NodeJS.ProcessEnv;
  powerSupplyRoot?: string;
  cliPresent?: (command: string) => Promise<boolean>;
}

async function defaultCliPresent(command: string, targetPlatform: NodeJS.Platform, env: NodeJS.ProcessEnv): Promise<boolean> {
  const extensions = targetPlatform === "win32" ? [".exe", ".cmd", ".bat"] : [""];
  const paths = (env.PATH ?? "").split(delimiter).filter(Boolean);
  const candidates = paths.flatMap((directory) => extensions.map((extension) => join(directory, command + extension)));
  return (await Promise.all(candidates.map((path) => access(path, constants.X_OK).then(() => true, () => false)))).some(Boolean);
}

async function commandOutput(run: CommandRunner, command: string, args: string[]): Promise<string> {
  try {
    const result = await run(command, args, { timeoutMs: 2500 });
    return result.code === 0 ? result.stdout.toString("utf8") : "";
  } catch {
    return "";
  }
}

async function nvidiaGpus(run: CommandRunner): Promise<DeviceGpuTelemetry[]> {
  const output = await commandOutput(run, "nvidia-smi", [
    "--query-gpu=name,memory.total,memory.free,utilization.gpu,temperature.gpu",
    "--format=csv,noheader,nounits",
  ]);
  return output.trim().split("\n").flatMap((line) => {
    if (!line.trim()) return [];
    const [gpuName, total, free, load, temperature] = line.split(",").map((part) => part.trim());
    const parsed = z.object({
      gpuName: z.string().min(1),
      total: z.number().nonnegative(),
      free: z.number().nonnegative(),
      load: z.number().min(0).max(100),
    }).safeParse({ gpuName, total: Number(total), free: Number(free), load: Number(load) });
    if (!parsed.success) return [];
    const result = parsed.data;
    return [{
      gpuName: result.gpuName,
      vramTotalMb: result.total,
      vramFreeMb: Math.min(result.total, result.free),
      gpuLoadPct: result.load,
      temperatureC: temperature && Number.isFinite(Number(temperature)) ? Number(temperature) : null,
      loadedModels: [],
    }];
  });
}

async function gpuTelemetry(
  run: CommandRunner,
  targetPlatform: NodeJS.Platform,
  gpuModels: string[],
  ramTotalMb: number,
  ramFreeMb: number,
): Promise<DeviceGpuTelemetry[]> {
  if (targetPlatform !== "darwin") {
    const gpus = await nvidiaGpus(run);
    if (gpus.length === 1 && gpus[0]) gpus[0].loadedModels = gpuModels;
    return gpus;
  }
  const output = await commandOutput(run, "system_profiler", ["SPDisplaysDataType", "-json"]);
  if (!output) return [];
  try {
    const result = z.object({ SPDisplaysDataType: z.array(z.object({ sppci_model: z.string().min(1) })) }).parse(JSON.parse(output));
    return result.SPDisplaysDataType.map(({ sppci_model }) => ({
      gpuName: sppci_model,
      vramTotalMb: ramTotalMb,
      vramFreeMb: ramFreeMb,
      gpuLoadPct: 0,
      temperatureC: null,
      loadedModels: gpuModels,
    }));
  } catch {
    return [];
  }
}

async function battery(
  run: CommandRunner,
  targetPlatform: NodeJS.Platform,
  powerSupplyRoot: string,
): Promise<number | null> {
  try {
    if (targetPlatform === "linux") {
      const entry = (await readdir(powerSupplyRoot)).find((name) => name.startsWith("BAT"));
      if (!entry) return null;
      return z.coerce.number().min(0).max(100).parse((await readFile(join(powerSupplyRoot, entry, "capacity"), "utf8")).trim());
    }
    if (targetPlatform === "darwin") {
      const match = /\b(\d+)%/.exec(await commandOutput(run, "pmset", ["-g", "batt"]));
      return match?.[1] ? z.coerce.number().min(0).max(100).parse(match[1]) : null;
    }
    if (targetPlatform === "win32") {
      const value = (await commandOutput(run, "powershell.exe", [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        "(Get-CimInstance Win32_Battery | Select-Object -First 1).EstimatedChargeRemaining",
      ])).trim();
      return value ? z.coerce.number().min(0).max(100).parse(value) : null;
    }
  } catch {
    return null;
  }
  return null;
}

export async function probeHardware(
  inference: Pick<LocalInferencePlugin, "probe" | "loadedModels">,
  guard: Pick<DesktopInputGuard, "status">,
  options: ProbeHardwareOptions = {},
): Promise<DeviceHardwareState> {
  const run = options.run ?? runProcess;
  const targetPlatform = options.platform ?? platform();
  const env = options.env ?? process.env;
  const checkCli = options.cliPresent ?? ((command: string) => defaultCliPresent(command, targetPlatform, env));
  const powerSupplyRoot = options.powerSupplyRoot ?? "/sys/class/power_supply";
  const ramTotalMb = mb(options.totalMemBytes ?? totalmem());
  const ramFreeMb = Math.min(ramTotalMb, mb(options.freeMemBytes ?? freemem()));

  const [localModels, loadedModels, detected, batteryPct, desktop] = await Promise.all([
    inference.probe().catch(() => [] as string[]),
    inference.loadedModels().catch(() => [] as string[]),
    Promise.all(trackedClis.map((command) => checkCli(command).catch(() => false))),
    battery(run, targetPlatform, powerSupplyRoot),
    guard.status().catch(() => ({ desktopInputIdleMs: 0, autoSuspended: true })),
  ]);

  const gpus = await gpuTelemetry(run, targetPlatform, loadedModels, ramTotalMb, ramFreeMb);
  const temp = Math.max(0, ...gpus.map((gpu) => gpu.temperatureC ?? 0));
  const thermalState = temp >= 90 ? "critical" : temp >= 80 ? "serious" : temp >= 68 ? "fair" : temp > 0 ? "nominal" : "unknown";
  const os = targetPlatform === "linux" && env.WAYLAND_DISPLAY
    ? (env.HYPRLAND_INSTANCE_SIGNATURE ? "Linux / Wayland / Hyprland" : "Linux / Wayland")
    : targetPlatform;

  return DeviceHardwareStateSchema.parse({
    os,
    arch: options.arch ?? arch(),
    cpuCores: options.cpuCores ?? availableParallelism(),
    ramTotalMb,
    ramFreeMb,
    batteryPct,
    localModels,
    localClis: trackedClis.filter((_, index) => detected[index]),
    thermalState,
    gpus,
    ...desktop,
  });
}
