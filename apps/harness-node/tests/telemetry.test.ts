import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test, vi } from "vitest";
import { DesktopInputGuard } from "../src/plugins/desktop.js";
import { LocalInferencePlugin } from "../src/plugins/inference.js";
import type { CommandRunner } from "../src/plugins/process.js";
import { probeHardware } from "../src/telemetry.js";

function stubInference(models: string[], loaded: string[]) {
  const request = vi.fn(async (url: string) => {
    if (url.endsWith("/models")) return Response.json({ data: models.map((id) => ({ id })) });
    if (url.endsWith("/api/ps")) {
      return Response.json({
        models: [
          ...loaded.map((name) => ({ name, size_vram: 4_000_000_000 })),
          { name: "cpu-only:1b", size_vram: 0 },
        ],
      });
    }
    return new Response(null, { status: 404 });
  });
  return new LocalInferencePlugin([{ kind: "ollama", url: "http://127.0.0.1:11434/v1" }], request as typeof fetch);
}

describe("probeHardware", () => {
  test("parses NVIDIA CSV, skips malformed lines, detects Linux battery and Hyprland, and populates single-GPU loadedModels", async () => {
    const powerDir = await mkdtemp(join(tmpdir(), "cw-bat-test-"));
    try {
      await mkdir(join(powerDir, "BAT0"));
      await writeFile(join(powerDir, "BAT0", "capacity"), "84\n");

      const run: CommandRunner = async (command) => {
        if (command === "nvidia-smi") {
          return {
            code: 0,
            stdout: Buffer.from([
              "NVIDIA GeForce RTX 4090, 24576, 30000, 42, 72",
              "malformed, not-a-number, 100, 10, 50",
              ", 8192, 4096, 10, 40",
            ].join("\n")),
            stderr: "",
          };
        }
        return { code: 1, stdout: Buffer.alloc(0), stderr: "" };
      };

      const inference = stubInference(["qwen2.5:7b", "llama3.2:3b"], ["qwen2.5:7b"]);
      const guard = new DesktopInputGuard(async () => 15_000);
      const hardware = await probeHardware(inference, guard, {
        run,
        platform: "linux",
        arch: "x64",
        cpuCores: 16,
        totalMemBytes: 32 * 1024 ** 3,
        freeMemBytes: 16 * 1024 ** 3,
        env: { WAYLAND_DISPLAY: "wayland-1", HYPRLAND_INSTANCE_SIGNATURE: "sig-1" },
        powerSupplyRoot: powerDir,
        cliPresent: async (cmd) => cmd === "ollama" || cmd === "codex",
      });

      expect(hardware.os).toBe("Linux / Wayland / Hyprland");
      expect(hardware.batteryPct).toBe(84);
      expect(hardware.thermalState).toBe("fair");
      expect(hardware.localClis).toEqual(["codex", "ollama"]);
      expect(hardware.localModels).toEqual(["qwen2.5:7b", "llama3.2:3b"]);
      expect(hardware.gpus).toEqual([{
        gpuName: "NVIDIA GeForce RTX 4090",
        vramTotalMb: 24576,
        vramFreeMb: 24576, // clamped to total
        gpuLoadPct: 42,
        temperatureC: 72,
        loadedModels: ["qwen2.5:7b"],
      }]);
    } finally {
      await rm(powerDir, { recursive: true, force: true });
    }
  });

  test("parses macOS system_profiler JSON and pmset battery", async () => {
    const run: CommandRunner = async (command) => {
      if (command === "system_profiler") {
        return {
          code: 0,
          stdout: Buffer.from(JSON.stringify({ SPDisplaysDataType: [{ sppci_model: "Apple M4 Max" }] })),
          stderr: "",
        };
      }
      if (command === "pmset") {
        return {
          code: 0,
          stdout: Buffer.from("Now drawing from 'Battery Power'\n -InternalBattery-0\t63%; discharging; 5:12 remaining\n"),
          stderr: "",
        };
      }
      return { code: 1, stdout: Buffer.alloc(0), stderr: "" };
    };

    const inference = stubInference(["mlx-community/Qwen2.5-7B"], ["mlx-community/Qwen2.5-7B"]);
    const guard = new DesktopInputGuard(async () => 20_000);
    const hardware = await probeHardware(inference, guard, {
      run,
      platform: "darwin",
      arch: "arm64",
      cpuCores: 16,
      totalMemBytes: 64 * 1024 ** 3,
      freeMemBytes: 40 * 1024 ** 3,
      cliPresent: async () => false,
    });

    expect(hardware.os).toBe("darwin");
    expect(hardware.batteryPct).toBe(63);
    expect(hardware.thermalState).toBe("unknown");
    expect(hardware.gpus).toEqual([{
      gpuName: "Apple M4 Max",
      vramTotalMb: 65_536,
      vramFreeMb: 40_960,
      gpuLoadPct: 0,
      temperatureC: null,
      loadedModels: ["mlx-community/Qwen2.5-7B"],
    }]);
  });

  test("parses Windows battery and classifies thermal states across multi-GPU systems without misattributing loadedModels", async () => {
    const cases: Array<{ temps: [number, number]; expected: "nominal" | "fair" | "serious" | "critical" }> = [
      { temps: [45, 55], expected: "nominal" },
      { temps: [60, 68], expected: "fair" },
      { temps: [75, 84], expected: "serious" },
      { temps: [70, 92], expected: "critical" },
    ];

    for (const { temps, expected } of cases) {
      const run: CommandRunner = async (command) => {
        if (command === "nvidia-smi") {
          return {
            code: 0,
            stdout: Buffer.from([
              `RTX 4090 #0, 24576, 12000, 35, ${temps[0]}`,
              `RTX 4090 #1, 24576, 20000, 10, ${temps[1]}`,
            ].join("\n")),
            stderr: "",
          };
        }
        if (command === "powershell.exe") {
          return { code: 0, stdout: Buffer.from("91\r\n"), stderr: "" };
        }
        return { code: 1, stdout: Buffer.alloc(0), stderr: "" };
      };

      const inference = stubInference(["qwen2.5:7b"], ["qwen2.5:7b"]);
      const guard = new DesktopInputGuard(async () => 10_000);
      const hardware = await probeHardware(inference, guard, {
        run,
        platform: "win32",
        arch: "x64",
        cpuCores: 24,
        totalMemBytes: 64 * 1024 ** 3,
        freeMemBytes: 32 * 1024 ** 3,
        cliPresent: async () => false,
      });

      expect(hardware.batteryPct).toBe(91);
      expect(hardware.thermalState).toBe(expected);
      expect(hardware.gpus).toHaveLength(2);
      // Multi-GPU cannot attribute Ollama /api/ps to a single GPU deterministically.
      expect(hardware.gpus[0]?.loadedModels).toEqual([]);
      expect(hardware.gpus[1]?.loadedModels).toEqual([]);
    }
  });

  test("degrades gracefully when inference, GPU, battery, and guard probes fail", async () => {
    const failingRun: CommandRunner = async () => {
      throw new Error("command unavailable");
    };
    const failingInference = {
      async probe() { throw new Error("ollama offline"); },
      async loadedModels() { throw new Error("ollama ps offline"); },
    };
    const failingGuard = {
      async status() { throw new Error("idle probe failed"); },
    };

    const hardware = await probeHardware(failingInference, failingGuard, {
      run: failingRun,
      platform: "darwin",
      arch: "arm64",
      cpuCores: 8,
      totalMemBytes: 16 * 1024 ** 3,
      freeMemBytes: 8 * 1024 ** 3,
      cliPresent: async () => { throw new Error("fs error"); },
    });

    expect(hardware).toMatchObject({
      os: "darwin",
      batteryPct: null,
      thermalState: "unknown",
      localModels: [],
      localClis: [],
      gpus: [],
      desktopInputIdleMs: 0,
      autoSuspended: true,
    });
  });
});
