export type DeployRuntime =
  | "cloudflare"
  | "vercel"
  | "netlify"
  | "node"
  | "unknown";

/**
 * Best-effort guess of where the server is running. The build-time
 * `DEPLOY_TARGET` is not available at runtime, so this looks at what each host
 * exposes: Workers set `navigator.userAgent`, Vercel and Netlify set marker
 * environment variables. Informational only; never branch behaviour on it.
 */
export function detectRuntime(input: {
  userAgent?: string | null;
  env?: Readonly<Record<string, string | undefined>>;
  hasNodeProcess?: boolean;
}): DeployRuntime {
  if (input.userAgent === "Cloudflare-Workers") return "cloudflare";
  const env = input.env ?? {};
  if (env.VERCEL) return "vercel";
  if (env.NETLIFY) return "netlify";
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

/** Structurally typed subset of Cloudflare's `request.cf` object we read. */
export interface RuntimeMetricsRequestCf {
  colo?: unknown;
  country?: unknown;
}

export interface RuntimeMetricsInput {
  runtime: DeployRuntime;
  env?: Readonly<Record<string, unknown>> | null;
  process?: RuntimeMetricsProcess | null;
  requestCf?: RuntimeMetricsRequestCf | null;
}

export interface CloudflareRuntimeMetrics {
  runtime: "cloudflare";
  colo: string | null;
  country: string | null;
  hyperdriveFreshConfigured: boolean;
  hyperdriveCachedConfigured: boolean;
  redisConfigured: boolean;
}

export interface NodeRuntimeMetrics {
  runtime: "node" | "vercel" | "netlify" | "unknown";
  nodeVersion: string | null;
  platform: string | null;
  uptimeSeconds: number | null;
  memoryRssBytes: number | null;
  memoryHeapUsedBytes: number | null;
  memoryHeapTotalBytes: number | null;
  region: string | null;
  redisConfigured: boolean;
}

export type RuntimeMetrics = CloudflareRuntimeMetrics | NodeRuntimeMetrics;

function readString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function readNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function readNodeMetrics(
  runtime: NodeRuntimeMetrics["runtime"],
  input: RuntimeMetricsInput,
  env: Readonly<Record<string, unknown>>,
): NodeRuntimeMetrics {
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

  let region: string | null = null;
  if (runtime === "vercel") {
    region = readString(env.VERCEL_REGION);
  } else if (runtime === "netlify") {
    region = readString(env.AWS_REGION) ?? readString(env.REGION);
  }

  return {
    runtime,
    nodeVersion,
    platform,
    uptimeSeconds,
    memoryRssBytes,
    memoryHeapUsedBytes,
    memoryHeapTotalBytes,
    region,
    redisConfigured: Boolean(env.REDIS_URL),
  };
}

/**
 * Non-sensitive runtime telemetry for the settings page. Pure: the caller
 * injects the runtime, environment, Node process and Cloudflare `request.cf`,
 * so this can be unit tested without a real host. Never returns connection
 * strings, URLs, tokens or secrets — only names, flags and numeric gauges.
 */
export function readRuntimeMetrics(
  input: RuntimeMetricsInput & { runtime: "cloudflare" },
): CloudflareRuntimeMetrics;
export function readRuntimeMetrics(
  input: RuntimeMetricsInput & {
    runtime: Exclude<DeployRuntime, "cloudflare">;
  },
): NodeRuntimeMetrics;
export function readRuntimeMetrics(input: RuntimeMetricsInput): RuntimeMetrics;
export function readRuntimeMetrics(input: RuntimeMetricsInput): RuntimeMetrics {
  const env = input.env ?? {};
  const redisConfigured = Boolean(env.REDIS_URL);

  if (input.runtime === "cloudflare") {
    const requestCf = input.requestCf ?? null;
    return {
      runtime: "cloudflare",
      colo: readString(requestCf?.colo),
      country: readString(requestCf?.country),
      hyperdriveFreshConfigured: Boolean(
        env.HYPERDRIVE_FRESH ?? env.HYPERDRIVE,
      ),
      hyperdriveCachedConfigured: Boolean(env.HYPERDRIVE),
      redisConfigured,
    };
  }

  return readNodeMetrics(input.runtime, input, env);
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
