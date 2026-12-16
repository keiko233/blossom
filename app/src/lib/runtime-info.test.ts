import { describe, expect, it } from "vitest";

import {
  classifyLatencyStatus,
  detectRuntime,
  type RuntimeMetricsProcess,
  readRuntimeMetrics,
} from "./runtime-info";

describe("detectRuntime", () => {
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
  it("reads Node process telemetry", () => {
    const metrics = readRuntimeMetrics({
      runtime: "node",
      env: { REDIS_URL: "rediss://example" },
      process: nodeProcess,
    });

    expect(metrics).toEqual({
      runtime: "node",
      nodeVersion: "v26.1.0",
      platform: "linux/x64",
      uptimeSeconds: 3661,
      memoryRssBytes: 200 * 1024 ** 2,
      memoryHeapUsedBytes: 50 * 1024 ** 2,
      memoryHeapTotalBytes: 120 * 1024 ** 2,
      region: null,
      redisConfigured: true,
    });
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
