import { describe, expect, it } from "vitest";

import {
  ACTIVE_WORKLOAD_ENGINES,
  canonicalizeWorkloadConfig,
  getWorkloadEngineDescriptor,
  isActiveWorkloadEngine,
  isHostWorkloadConverged,
  isWorkloadEngine,
  listWorkloadEngineDescriptors,
  WORKLOAD_ENGINES,
} from "./host-workloads";

describe("host-workloads domain catalog", () => {
  it("exposes builtin engines and extensible runtime slots cleanly", () => {
    expect(ACTIVE_WORKLOAD_ENGINES).toEqual(["sing-box", "gost-v3"]);
    expect(WORKLOAD_ENGINES.length).toBeGreaterThanOrEqual(6);

    const builtins = listWorkloadEngineDescriptors({ tier: "builtin" });
    expect(builtins.map((d) => d.engine)).toEqual(["sing-box", "gost-v3"]);
    expect(getWorkloadEngineDescriptor("sing-box").defaultReconciler).toBe(
      "server-agent",
    );
    expect(getWorkloadEngineDescriptor("gost-v3").installPlaybookSlug).toBe(
      "deploy-gost-tunnel",
    );

    const extensions = listWorkloadEngineDescriptors({
      tier: "extension_slot",
    });
    expect(extensions.map((d) => d.engine)).toContain("wireguard");
    expect(extensions.map((d) => d.engine)).toContain("tailscale");

    expect(isWorkloadEngine("gost-v3")).toBe(true);
    expect(isWorkloadEngine("wireguard")).toBe(true);
    expect(isWorkloadEngine("unknown")).toBe(false);
    expect(isActiveWorkloadEngine("gost-v3")).toBe(true);
    expect(isActiveWorkloadEngine("wireguard")).toBe(false);
  });

  it("evaluates workload convergence strictly for publish-gate safety", () => {
    const base = {
      enabled: true,
      desiredConfigHash: "sha256:aaa",
      appliedConfigHash: "sha256:aaa",
      runtimeState: "running" as const,
      reconcileState: "synced" as const,
    };
    expect(isHostWorkloadConverged(base)).toBe(true);
    expect(isHostWorkloadConverged({ ...base, enabled: false })).toBe(false);
    expect(
      isHostWorkloadConverged({
        ...base,
        appliedConfigHash: "sha256:bbb",
      }),
    ).toBe(false);
    expect(
      isHostWorkloadConverged({
        ...base,
        runtimeState: "starting",
      }),
    ).toBe(false);
    expect(
      isHostWorkloadConverged({
        ...base,
        reconcileState: "pending",
      }),
    ).toBe(false);
  });

  it("canonicalizes nested config objects deterministically regardless of key order", () => {
    const a = { b: 1, a: [{ y: "two", x: "one", z: undefined }] };
    const b = { a: [{ x: "one", y: "two" }], b: 1 };
    expect(canonicalizeWorkloadConfig(a)).toBe(canonicalizeWorkloadConfig(b));
  });
});
