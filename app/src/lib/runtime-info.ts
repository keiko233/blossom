export type DeployRuntime = "node" | "unknown";

/**
 * Best-effort runtime check for the settings page. Informational only.
 */
export function detectRuntime(input: {
  userAgent?: string | null;
  env?: Readonly<Record<string, string | undefined>>;
  hasNodeProcess?: boolean;
}): DeployRuntime {
  return input.hasNodeProcess === false ? "unknown" : "node";
}

/** Structurally typed subset of the Node `process` global we read. */
export interface RuntimeMetricsProcess {
  version?: string;
  platform?: string;
  arch?: string;
  uptime?: () => number;
  memoryUsage?: () => {
    rss?: number;
    heapUsed?: number;
    heapTotal?: number;
  };
}

export interface RuntimeMetricsInput {
  runtime: DeployRuntime;
  env?: Readonly<Record<string, unknown>> | null;
  process?: RuntimeMetricsProcess | null;
}

export interface NodeRuntimeMetrics {
  runtime: DeployRuntime;
  nodeVersion: string | null;
  platform: string | null;
  uptimeSeconds: number | null;
  memoryRssBytes: number | null;
  memoryHeapUsedBytes: number | null;
  memoryHeapTotalBytes: number | null;
  region: string | null;
  redisConfigured: boolean;
}

export type RuntimeMetrics = NodeRuntimeMetrics;

function readString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function readNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/**
 * Non-sensitive runtime telemetry for the settings page. Pure: the caller
 * injects the runtime, environment, and Node process so this can be unit
 * tested without a real host.
 */
export function readRuntimeMetrics(
  input: RuntimeMetricsInput,
): NodeRuntimeMetrics {
  const env = input.env ?? {};
  const proc = input.process ?? null;

  const nodeVersion = readString(proc?.version);
  const platform =
    readString(proc?.platform) !== null && readString(proc?.arch) !== null
      ? `${proc?.platform}/${proc?.arch}`
      : null;

  let uptimeSeconds: number | null = null;
  if (typeof proc?.uptime === "function") {
    try {
      const value = readNumber(proc.uptime());
      uptimeSeconds = value === null ? null : Math.round(value);
    } catch {
      uptimeSeconds = null;
    }
  }

  let memoryRssBytes: number | null = null;
  let memoryHeapUsedBytes: number | null = null;
  let memoryHeapTotalBytes: number | null = null;
  if (typeof proc?.memoryUsage === "function") {
    try {
      const usage = proc.memoryUsage();
      memoryRssBytes = readNumber(usage?.rss);
      memoryHeapUsedBytes = readNumber(usage?.heapUsed);
      memoryHeapTotalBytes = readNumber(usage?.heapTotal);
    } catch {
      // Telemetry reads are best-effort; fall back to nulls.
    }
  }

  return {
    runtime: input.runtime,
    nodeVersion,
    platform,
    uptimeSeconds,
    memoryRssBytes,
    memoryHeapUsedBytes,
    memoryHeapTotalBytes,
    region: null,
    redisConfigured: Boolean(env.REDIS_URL),
  };
}

export type LatencyStatus = "good" | "moderate" | "slow" | "error";

/**
 * Classifies a measured database latency for the status dot. A failed or
 * missing measurement is always "error"; otherwise thresholds are absolute.
 */
export function classifyLatencyStatus(
  latencyMs: number | null,
  ok: boolean,
): LatencyStatus {
  if (!ok || latencyMs === null) return "error";
  if (latencyMs < 50) return "good";
  if (latencyMs < 200) return "moderate";
  return "slow";
}
