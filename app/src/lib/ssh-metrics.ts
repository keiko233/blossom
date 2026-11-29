import type { SshSession } from "@blossom/contracts/ssh";
import type { SshHostTelemetrySample } from "@blossom/contracts/ssh-host-ops";

import { decodeSshOutput, execText } from "@/lib/ssh-exec";

/**
 * Live SSH-host telemetry (spec §5.3) from `/proc`, sudo-free.
 *
 * With a streaming engine, ONE long-running exec channel prints a framed
 * sample every interval, so a viewer costs one SSH channel regardless of
 * duration (hosts default to `MaxSessions 10`). Engines without streaming
 * fall back to one short exec per interval on the same pooled connection.
 * Samples carry `networkScope: "ssh-host"` and are never persisted to the
 * 60-second history.
 */

export const SSH_METRICS_DEFAULT_INTERVAL_SECONDS = 2;
const SAMPLE_BEGIN = "@@sample";
const SAMPLE_END = "@@end";
const MAX_BUFFER_CHARS = 256 * 1024;

const SAMPLE_BODY = [
  `echo ${SAMPLE_BEGIN}`,
  "cat /proc/uptime",
  "head -n 1 /proc/stat",
  "grep -E '^(MemTotal|MemAvailable):' /proc/meminfo",
  "tail -n +3 /proc/net/dev",
  "df -kP / | tail -n 1",
  `echo ${SAMPLE_END}`,
].join("; ");

export function sshMetricsStreamCommand(intervalSeconds: number): string {
  const interval = Math.min(60, Math.max(1, Math.floor(intervalSeconds)));
  return `while :; do ${SAMPLE_BODY}; sleep ${interval}; done`;
}

export const SSH_METRICS_ONESHOT_COMMAND = SAMPLE_BODY;

export interface ProcSample {
  uptimeSeconds: number;
  cpuTotal: number;
  cpuIdle: number;
  memTotalBytes: number | null;
  memAvailableBytes: number | null;
  rxBytes: number;
  txBytes: number;
  interfaces: string[];
  diskUsedBytes: number | null;
  diskTotalBytes: number | null;
}

/** Parses one framed block (between the markers). */
export function parseProcSample(block: string): ProcSample | null {
  const lines = block
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  const uptime = Number(lines[0]?.split(/\s+/)[0]);
  const cpuLine = lines.find((line) => line.startsWith("cpu "));
  if (!Number.isFinite(uptime) || !cpuLine) return null;
  const cpu = cpuLine.split(/\s+/).slice(1).map(Number);
  if (cpu.length < 4 || cpu.some((value) => !Number.isFinite(value)))
    return null;
  // user nice system idle iowait irq softirq steal (guest is already in user).
  const cpuTotal = cpu.slice(0, 8).reduce((sum, value) => sum + value, 0);
  const cpuIdle = (cpu[3] ?? 0) + (cpu[4] ?? 0);
  const memValue = (key: string) => {
    const match = lines
      .find((line) => line.startsWith(`${key}:`))
      ?.match(/(\d+)\s*kB/);
    return match ? Number(match[1]) * 1024 : null;
  };
  let rxBytes = 0;
  let txBytes = 0;
  const interfaces: string[] = [];
  for (const line of lines) {
    const match = /^([^:\s]+):\s*(.*)$/.exec(line);
    if (!match || match[1] === "MemTotal" || match[1] === "MemAvailable")
      continue;
    const name = match[1]!;
    const fields = match[2]!.split(/\s+/).map(Number);
    if (fields.length < 9 || fields.some((value) => !Number.isFinite(value)))
      continue;
    if (name === "lo") continue;
    interfaces.push(name);
    rxBytes += fields[0]!;
    txBytes += fields[8]!;
  }
  const disk = lines.at(-1)?.split(/\s+/);
  const diskTotal = disk && disk.length >= 6 ? Number(disk[1]) * 1024 : NaN;
  const diskUsed = disk && disk.length >= 6 ? Number(disk[2]) * 1024 : NaN;
  return {
    uptimeSeconds: uptime,
    cpuTotal,
    cpuIdle,
    memTotalBytes: memValue("MemTotal"),
    memAvailableBytes: memValue("MemAvailable"),
    rxBytes,
    txBytes,
    interfaces: interfaces.sort(),
    diskUsedBytes: Number.isFinite(diskUsed) ? diskUsed : null,
    diskTotalBytes: Number.isFinite(diskTotal) ? diskTotal : null,
  };
}

/** Incrementally extracts framed blocks from a byte stream. */
export class ProcSampleFramer {
  private buffer = "";

  push(chunk: string): string[] {
    this.buffer += chunk;
    const blocks: string[] = [];
    for (;;) {
      const begin = this.buffer.indexOf(`${SAMPLE_BEGIN}\n`);
      if (begin === -1) break;
      const end = this.buffer.indexOf(`\n${SAMPLE_END}`, begin);
      if (end === -1) break;
      blocks.push(this.buffer.slice(begin + SAMPLE_BEGIN.length + 1, end));
      this.buffer = this.buffer.slice(end + SAMPLE_END.length + 1);
    }
    if (this.buffer.length > MAX_BUFFER_CHARS) this.buffer = "";
    return blocks;
  }
}

/**
 * Turns successive counter samples into rates. The scope key changes when
 * the host reboots or its interface set changes, which starts a new series.
 */
export class SshHostTelemetryComputer {
  private previous: { sample: ProcSample; at: number } | null = null;

  constructor(private readonly serverId: string) {}

  next(sample: ProcSample, at: Date): SshHostTelemetrySample {
    const previous = this.previous;
    this.previous = { sample, at: at.getTime() };
    const bootEpoch = Math.round(
      (at.getTime() / 1000 - sample.uptimeSeconds) / 60,
    );
    const scopeKey =
      `ssh-host:${this.serverId}:${bootEpoch}:${sample.interfaces.join(",")}`.slice(
        0,
        256,
      );
    const sameSeries =
      previous !== null &&
      previous.sample.interfaces.join(",") === sample.interfaces.join(",") &&
      sample.uptimeSeconds > previous.sample.uptimeSeconds;
    const cpuDelta = sameSeries
      ? sample.cpuTotal - previous.sample.cpuTotal
      : 0;
    const idleDelta = sameSeries ? sample.cpuIdle - previous.sample.cpuIdle : 0;
    const windowMs = sameSeries ? Math.round(at.getTime() - previous.at) : 0;
    const memory =
      sample.memTotalBytes !== null && sample.memAvailableBytes !== null
        ? {
            used: Math.max(0, sample.memTotalBytes - sample.memAvailableBytes),
            total: sample.memTotalBytes,
          }
        : null;
    const disk =
      sample.diskUsedBytes !== null && sample.diskTotalBytes !== null
        ? {
            used: Math.min(sample.diskUsedBytes, sample.diskTotalBytes),
            total: sample.diskTotalBytes,
          }
        : null;
    const rate = (current: number, before: number) =>
      Math.max(0, ((current - before) * 1000) / windowMs);
    return {
      networkScope: "ssh-host",
      scopeKey,
      sampledAt: at.toISOString(),
      cpuPercent:
        cpuDelta > 0
          ? Math.min(
              100,
              Math.max(0, ((cpuDelta - idleDelta) / cpuDelta) * 100),
            )
          : null,
      memory,
      disk,
      network:
        sameSeries && windowMs >= 1 && windowMs <= 300_000
          ? {
              rxBytesPerSecond: rate(sample.rxBytes, previous.sample.rxBytes),
              txBytesPerSecond: rate(sample.txBytes, previous.sample.txBytes),
              windowMs,
            }
          : null,
    };
  }
}

export interface SshMetricsStreamOptions {
  serverId: string;
  intervalSeconds?: number;
  signal: AbortSignal;
  onSample(sample: SshHostTelemetrySample): void;
  now?: () => Date;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
}

function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    let timer: ReturnType<typeof setTimeout>;
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/** Runs until `signal` aborts or the channel ends. Never writes history. */
export async function runSshMetricsStream(
  session: Pick<SshSession, "exec" | "execStream">,
  options: SshMetricsStreamOptions,
): Promise<void> {
  const now = options.now ?? (() => new Date());
  const computer = new SshHostTelemetryComputer(options.serverId);
  const interval =
    options.intervalSeconds ?? SSH_METRICS_DEFAULT_INTERVAL_SECONDS;
  const emit = (block: string) => {
    const sample = parseProcSample(block);
    if (sample) options.onSample(computer.next(sample, now()));
  };

  if (session.execStream) {
    const stream = await session.execStream(sshMetricsStreamCommand(interval));
    const framer = new ProcSampleFramer();
    const reader = stream.readable.getReader();
    const onAbort = () => void stream.close().catch(() => undefined);
    options.signal.addEventListener("abort", onAbort, { once: true });
    try {
      while (!options.signal.aborted) {
        const { value, done } = await reader.read();
        if (done) break;
        for (const block of framer.push(decodeSshOutput(value))) emit(block);
      }
    } finally {
      options.signal.removeEventListener("abort", onAbort);
      reader.releaseLock();
      await stream.close().catch(() => undefined);
    }
    return;
  }

  const sleep = options.sleep ?? abortableSleep;
  while (!options.signal.aborted) {
    const result = await execText(session, SSH_METRICS_ONESHOT_COMMAND, {
      timeoutMs: 10_000,
    });
    if (result.exitCode === 0) {
      for (const block of new ProcSampleFramer().push(result.stdout))
        emit(block);
    }
    await sleep(interval * 1000, options.signal);
  }
}
