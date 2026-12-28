import { describe, expect, it } from "vitest";

import {
  filterTunnels,
  searchToTunnelFilter,
  tunnelLifecycleStatus,
  tunnelSearchSchema,
  type TunnelFilterable,
} from "./tunnel-search";

const sampleTunnels: TunnelFilterable[] = [
  {
    id: "t1",
    name: "hk-to-jp-mwss",
    remark: "Main transit",
    enabled: true,
    mode: "port_relay",
    entryServerId: "srv-hk",
    entryServerName: "HK Edge",
    entryServerAddress: "203.0.113.10",
    listenPort: 10443,
    targetNodeName: "JP VLESS Reality",
    targetAddress: null,
    affectedServerIds: ["srv-jp", "srv-hk"],
    converged: true,
  },
  {
    id: "t2",
    name: "sg-socks",
    remark: null,
    enabled: true,
    mode: "standalone_service",
    entryServerId: "srv-sg",
    entryServerName: "SG Hub",
    entryServerAddress: "198.51.100.20",
    listenPort: 1080,
    targetNodeName: null,
    targetAddress: "example.org",
    affectedServerIds: ["srv-sg"],
    converged: false,
  },
  {
    id: "t3",
    name: "legacy-us",
    remark: "Paused relay",
    enabled: false,
    mode: "port_relay",
    entryServerId: "srv-us",
    entryServerName: "US West",
    entryServerAddress: "192.0.2.30",
    listenPort: 8443,
    targetNodeName: null,
    targetAddress: "10.0.0.5",
    affectedServerIds: ["srv-us"],
    converged: false,
  },
];

describe("tunnelSearchSchema", () => {
  it("accepts empty params and strips blank strings", () => {
    expect(tunnelSearchSchema.parse({})).toEqual({});
    expect(
      tunnelSearchSchema.parse({
        q: "   ",
        host: "",
        mode: "bogus",
        status: "unknown",
        selected: "  ",
      }),
    ).toEqual({});
  });

  it("keeps valid filters and trims whitespace", () => {
    expect(
      tunnelSearchSchema.parse({
        q: "  jp  ",
        host: "srv-hk",
        mode: "port_relay",
        status: "pending",
        selected: "t1",
      }),
    ).toEqual({
      q: "jp",
      host: "srv-hk",
      mode: "port_relay",
      status: "pending",
      selected: "t1",
    });
  });
});

describe("searchToTunnelFilter", () => {
  it("provides clean defaults", () => {
    expect(searchToTunnelFilter({})).toEqual({
      q: "",
      host: "",
      mode: "all",
      status: "all",
      selected: null,
    });
  });
});

describe("tunnelLifecycleStatus", () => {
  it("prioritizes disabled over converged", () => {
    expect(tunnelLifecycleStatus({ enabled: false, converged: true })).toBe(
      "disabled",
    );
    expect(tunnelLifecycleStatus({ enabled: true, converged: true })).toBe(
      "converged",
    );
    expect(tunnelLifecycleStatus({ enabled: true, converged: false })).toBe(
      "pending",
    );
  });
});

describe("filterTunnels", () => {
  it("filters by host across entry and affected relay servers", () => {
    expect(
      filterTunnels(sampleTunnels, {
        q: "",
        host: "srv-jp",
        mode: "all",
        status: "all",
      }).map((t) => t.id),
    ).toEqual(["t1"]);
  });

  it("filters by mode and status", () => {
    expect(
      filterTunnels(sampleTunnels, {
        q: "",
        host: "",
        mode: "standalone_service",
        status: "pending",
      }).map((t) => t.id),
    ).toEqual(["t2"]);

    expect(
      filterTunnels(sampleTunnels, {
        q: "",
        host: "",
        mode: "all",
        status: "disabled",
      }).map((t) => t.id),
    ).toEqual(["t3"]);
  });

  it("matches name, host, port, and target case-insensitively", () => {
    expect(
      filterTunnels(sampleTunnels, {
        q: "10443",
        host: "",
        mode: "all",
        status: "all",
      }).map((t) => t.id),
    ).toEqual(["t1"]);
    expect(
      filterTunnels(sampleTunnels, {
        q: "reality",
        host: "",
        mode: "all",
        status: "all",
      }).map((t) => t.id),
    ).toEqual(["t1"]);
    expect(
      filterTunnels(sampleTunnels, {
        q: "198.51",
        host: "",
        mode: "all",
        status: "all",
      }).map((t) => t.id),
    ).toEqual(["t2"]);
  });
});
