import type { DeviceHardwareState, DeviceNodeRecord } from "./schemas/device.js";

export interface DemoNodeSpec {
  readonly id: "arch-hypr-gpu01" | "macbook-m4-max";
  readonly name: string;
}

export const DEMO_NODES: readonly DemoNodeSpec[] = [
  { id: "arch-hypr-gpu01", name: "Arch Hyprland RTX 4090" },
  { id: "macbook-m4-max", name: "MacBook M4 Max" },
];

export function demoHardware(id: string): DeviceHardwareState {
  const mac = id === "macbook-m4-max";
  const models = mac ? ["mlx-community/Qwen2.5-7B-Instruct-4bit"] : ["qwen2.5:7b", "llama3.2:3b"];
  return {
    os: mac ? "macOS" : "Arch Linux / Wayland / Hyprland",
    arch: mac ? "arm64" : "x64",
    cpuCores: mac ? 16 : 32,
    ramTotalMb: 65_536,
    ramFreeMb: mac ? 49_152 : 48_128,
    batteryPct: mac ? 77 : null,
    thermalState: "nominal",
    localClis: ["gemini", "codex", ...(mac ? ["mlx"] : ["ollama"])],
    localModels: models,
    gpus: [{
      gpuName: mac ? "Apple M4 Max 40-core GPU" : "NVIDIA GeForce RTX 4090",
      vramTotalMb: mac ? 65_536 : 24_576,
      vramFreeMb: mac ? 49_152 : 18_432,
      gpuLoadPct: mac ? 6 : 12,
      loadedModels: models.slice(0, 1),
      temperatureC: mac ? null : 48,
    }],
    desktopInputIdleMs: 120_000,
    autoSuspended: false,
  };
}

export function createDemoNodeRecord(spec: DemoNodeSpec): DeviceNodeRecord {
  return {
    id: spec.id,
    name: spec.name,
    status: "offline",
    lastHeartbeatAtMs: null,
    hardware: demoHardware(spec.id),
    grants: [],
  };
}
