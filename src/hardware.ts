import { execSync } from "node:child_process";
import os from "node:os";
import { config, type CapabilityTier } from "./config.js";

// Automatic device hardware identification. So a contributor can just install and
// run (no manual PVP_NODE_TIER), the node probes its own GPU / CPU / RAM and maps
// it to a compute tier (the mint-rate class). The relay still cross-checks the
// declared tier against MEASURED generation latency and the audit-escrow gate, so
// a spoofed self-report cannot inflate earnings; auto-detection is a UX win, not a
// trust anchor.
//
// Detection is best-effort and cross-platform-tolerant: NVIDIA via nvidia-smi
// (works on Linux, Windows, and WSL2 with GPU passthrough), Apple Silicon via its
// unified memory, and a CPU/RAM heuristic as the floor. Anything that throws just
// falls back to the next signal.

export interface HardwareInfo {
  gpuName: string | null;
  vramMB: number | null;
  cpuModel: string;
  cpuCores: number;
  ramMB: number;
  platform: string;
}

function detectNvidia(): { name: string; vramMB: number } | null {
  try {
    const out = execSync("nvidia-smi --query-gpu=name,memory.total --format=csv,noheader,nounits", {
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 4000,
    }).toString();
    const first = out.split("\n").map((l) => l.trim()).filter(Boolean)[0];
    if (!first) return null;
    const [name, mem] = first.split(",").map((s) => s.trim());
    const vramMB = Number(mem);
    if (!name || !Number.isFinite(vramMB)) return null;
    return { name, vramMB };
  } catch {
    return null;
  }
}

export function detectHardware(): HardwareInfo {
  const cpus = os.cpus();
  const nvidia = detectNvidia();
  return {
    gpuName: nvidia?.name ?? null,
    vramMB: nvidia?.vramMB ?? null,
    cpuModel: cpus[0]?.model?.trim() ?? "unknown",
    cpuCores: cpus.length,
    ramMB: Math.round(os.totalmem() / (1024 * 1024)),
    platform: os.platform(),
  };
}

// Map detected hardware to a tier. Tiers + thresholds from the on-device
// capability research (project-ondevice-model-capability-2026): a discrete GPU's
// VRAM is the dominant signal; Apple Silicon's unified memory is the proxy; CPU
// cores + RAM are the floor when there is no usable GPU.
export function tierFromHardware(hw: HardwareInfo): CapabilityTier {
  if (hw.vramMB != null) {
    if (hw.vramMB >= 22000) return "t4"; // 24GB class (3090 / 4090 / 5090)
    if (hw.vramMB >= 11000) return "t3"; // 12-16GB class (5080 mobile, 4070/4080)
    if (hw.vramMB >= 7000) return "t2"; // 8-10GB class (still clears batch / light live)
    // a tiny GPU falls through to the CPU heuristic
  }
  if (hw.platform === "darwin") {
    // Apple Silicon: unified memory acts as VRAM.
    if (hw.ramMB >= 24000) return "t3";
    if (hw.ramMB >= 16000) return "t2";
    return "t1";
  }
  if (hw.cpuCores >= 12 && hw.ramMB >= 32000) return "t2"; // strong desktop CPU
  if (hw.cpuCores >= 8) return "t1";
  return "t0";
}

// A short human label for the dashboard / device_label default.
export function hardwareSummary(hw: HardwareInfo): string {
  if (hw.gpuName) return `${hw.gpuName} ${Math.round((hw.vramMB ?? 0) / 1024)}GB`;
  return `${hw.cpuModel} (${hw.cpuCores}c / ${Math.round(hw.ramMB / 1024)}GB)`;
}

// Apply the operator "Simulate nodes" overrides (config.simHardware) over the
// probed hardware, so one box can report many distinct devices. A field is
// overridden only when its env var is set; an EMPTY PVP_NODE_GPU_NAME means
// "no GPU" (null). A real node sets none of these and gets the probe verbatim.
function applyOverrides(hw: HardwareInfo): HardwareInfo {
  const o = config.simHardware;
  return {
    gpuName: o.gpuName !== undefined ? (o.gpuName ? o.gpuName : null) : hw.gpuName,
    vramMB: o.vramMB !== undefined ? o.vramMB : hw.vramMB,
    cpuModel: o.cpuModel ?? hw.cpuModel,
    cpuCores: o.cpuCores ?? hw.cpuCores,
    ramMB: o.ramMB ?? hw.ramMB,
    platform: hw.platform,
  };
}

// Detected once at module load (cheap, sync), with any simulation overrides
// applied. The CLI reads these.
export const hardware = applyOverrides(detectHardware());
export const hardwareTier = tierFromHardware(hardware);
export const hardwareLabel = hardwareSummary(hardware);
