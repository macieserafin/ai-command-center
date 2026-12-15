import { execFile } from 'node:child_process';
import { totalmem } from 'node:os';
import type { Hardware } from '@aicc/contracts';

/** Reads the first GPU from `nvidia-smi --query-gpu=name,memory.total --format=csv,noheader,nounits`. */
export function parseNvidiaSmi(output: string): Pick<Hardware, 'gpu' | 'vramGb'> {
  const [name, memory] = (output.split(/\r?\n/)[0] ?? '').split(',').map((part) => part.trim());
  const mebibytes = Number(memory);
  if (!name || !Number.isFinite(mebibytes) || mebibytes <= 0) return { gpu: null, vramGb: null };
  return { gpu: name, vramGb: Math.round((mebibytes / 1024) * 10) / 10 };
}

/** GPU and memory of this machine. No NVIDIA probe means unknown VRAM, never a guess. */
export async function probeHardware(): Promise<Hardware> {
  const output = await new Promise<string>((resolve) => {
    execFile('nvidia-smi', ['--query-gpu=name,memory.total', '--format=csv,noheader,nounits'], { timeout: 5000, windowsHide: true }, (error, stdout) => resolve(error ? '' : stdout));
  });
  return { ...parseNvidiaSmi(output), ramGb: Math.round((totalmem() / 1024 ** 3) * 10) / 10 };
}

/** The hardware does not change while AICC runs: probe once, on first use. */
export function cachedHardware(probe: () => Promise<Hardware> = probeHardware): () => Promise<Hardware> {
  let result: Promise<Hardware> | undefined;
  return () => (result ??= probe());
}
