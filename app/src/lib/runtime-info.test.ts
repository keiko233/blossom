import { describe, expect, it } from "vitest";

import {
  classifyLatencyStatus,
  detectRuntime,
  type RuntimeMetricsProcess,
  readRuntimeMetrics,
} from "./runtime-info";

describe("detectRuntime", () => {
  it("recognizes Cloudflare Workers by their user agent", () => {
    expect(
      detectRuntime({ userAgent: "Cloudflare-Workers", env: { VERCEL: "1" } }),
    ).toBe("cloudflare");
  });

  it("recognizes Vercel and Netlify by marker variables", () => {
    expect(
      detectRuntime({ userAgent: "Node.js/24", env: { VERCEL: "1" } }),
    ).toBe("vercel");
    expect(detectRuntime({ env: { NETLIFY: "true" } })).toBe("netlify");
  });

  it("defaults to node, or unknown without a Node process", () => {
    expect(detectRuntime({ env: {} })).toBe("node");
    expect(detectRuntime({ hasNodeProcess: false })).toBe("unknown");
  });
});

const nodeProcess: RuntimeMetricsProcess = {
  version: "v26.1.0",
  platform: "linux",
  arch: "x64",
  uptime: () => 3661.4,
  memoryUsage: () => ({
    rss: 200 * 1024 ** 2,
    heapUsed: 50 * 1024 ** 2,
    heapTotal: 120 * 1024 ** 2,
  }),
};

describe("readRuntimeMetrics", () => {
  it("reads Cloudflare colo, country and Hyperdrive flags", () => {
    const metrics = readRuntimeMetrics({
      runtime: "cloudflare",
      env: { HYPERDRIVE: true, HYPERDRIVE_FRESH: true },
      requestCf: { colo: "NRT", country: "JP" },
    });

    expect(metrics).toEqual({
      runtime: "cloudflare",
      colo: "NRT",
      country: "JP",
      hyperdriveFreshConfigured: true,
      hyperdriveCachedConfigured: true,
      redisConfigured: false,
    });
  });

  it("derives fresh Hyperdrive from the cached binding fallback", () => {
    const metrics = readRuntimeMetrics({
      runtime: "cloudflare",
      env: { HYPERDRIVE: true },
      requestCf: {},
    });

    expect(metrics.runtime).toBe("cloudflare");
    expect(metrics.hyperdriveCachedConfigured).toBe(true);
    expect(metrics.hyperdriveFreshConfigured).toBe(true);
    expect(metrics.colo).toBeNull();
    expect(metrics.country).toBeNull();
  });

  it("reports no Hyperdrive when nothing is bound on Cloudflare", () => {
    const metrics = readRuntimeMetrics({
      runtime: "cloudflare",
      env: { REDIS_URL: "rediss://example" },
      requestCf: null,
    });

    expect(metrics.runtime).toBe("cloudflare");
    expect(metrics.hyperdriveFreshConfigured).toBe(false);
    expect(metrics.hyperdriveCachedConfigured).toBe(false);
    expect(metrics.redisConfigured).toBe(true);
  });

  it("reads Node process telemetry on Vercel", () => {
    const metrics = readRuntimeMetrics({
      runtime: "vercel",
      env: { VERCEL_REGION: "fra1", REDIS_URL: "rediss://example" },
      process: nodeProcess,
    });

    expect(metrics).toEqual({
      runtime: "vercel",
      nodeVersion: "v26.1.0",
      platform: "linux/x64",
      uptimeSeconds: 3661,
      memoryRssBytes: 200 * 1024 ** 2,
      memoryHeapUsedBytes: 50 * 1024 ** 2,
      memoryHeapTotalBytes: 120 * 1024 ** 2,
      region: "fra1",
      redisConfigured: true,
    });
  });

  it("reads the Netlify region from AWS_REGION or REGION", () => {
    const aws = readRuntimeMetrics({
      runtime: "netlify",
      env: { AWS_REGION: "us-east-1", REGION: "eu-west-1" },
      process: nodeProcess,
    });
    expect(aws.region).toBe("us-east-1");

    const fallback = readRuntimeMetrics({
      runtime: "netlify",
      env: { REGION: "eu-west-1" },
      process: nodeProcess,
    });
    expect(fallback.region).toBe("eu-west-1");
  });

  it("has no region for plain Node", () => {
    const metrics = readRuntimeMetrics({
      runtime: "node",
      env: { VERCEL_REGION: "fra1" },
      process: nodeProcess,
    });
    expect(metrics.region).toBeNull();
  });

  it("returns nulls when the Node process is missing", () => {
    const metrics = readRuntimeMetrics({ runtime: "node" });

    expect(metrics).toEqual({
      runtime: "node",
      nodeVersion: null,
      platform: null,
      uptimeSeconds: null,
      memoryRssBytes: null,
      memoryHeapUsedBytes: null,
      memoryHeapTotalBytes: null,
      region: null,
      redisConfigured: false,
    });
  });

  it("tolerates partial process objects and throwing accessors", () => {
    const metrics = readRuntimeMetrics({
      runtime: "node",
      process: {
        version: "v26.0.0",
        platform: "darwin",
        uptime: () => {
          throw new Error("boom");
        },
        memoryUsage: () => {
          throw new Error("boom");
        },
      },
    });

    expect(metrics.runtime).toBe("node");
    expect(metrics.nodeVersion).toBe("v26.0.0");
    expect(metrics.platform).toBeNull();
    expect(metrics.uptimeSeconds).toBeNull();
    expect(metrics.memoryRssBytes).toBeNull();
    expect(metrics.memoryHeapUsedBytes).toBeNull();
    expect(metrics.memoryHeapTotalBytes).toBeNull();
  });

  it("ignores non-string Cloudflare geo fields", () => {
    const metrics = readRuntimeMetrics({
      runtime: "cloudflare",
      requestCf: { colo: 42, country: null },
    });

    expect(metrics.runtime).toBe("cloudflare");
    expect(metrics.colo).toBeNull();
    expect(metrics.country).toBeNull();
  });
});

describe("classifyLatencyStatus", () => {
  it("treats failed or missing pings as errors", () => {
    expect(classifyLatencyStatus(null, false)).toBe("error");
    expect(classifyLatencyStatus(12, false)).toBe("error");
    expect(classifyLatencyStatus(null, true)).toBe("error");
  });

  it("classifies latency thresholds", () => {
    expect(classifyLatencyStatus(0, true)).toBe("good");
    expect(classifyLatencyStatus(49.9, true)).toBe("good");
    expect(classifyLatencyStatus(50, true)).toBe("moderate");
    expect(classifyLatencyStatus(199.9, true)).toBe("moderate");
    expect(classifyLatencyStatus(200, true)).toBe("slow");
    expect(classifyLatencyStatus(2500, true)).toBe("slow");
  });
});
