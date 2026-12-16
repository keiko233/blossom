import { describe, expect, it } from "vitest";

import { HOST_CSV_TEMPLATE, parseHostCsv } from "./host-csv-import";

describe("parseHostCsv", () => {
  it("parses the built-in CSV template cleanly", () => {
    const result = parseHostCsv(HOST_CSV_TEMPLATE);
    expect(result.errors).toEqual([]);
    expect(result.rows).toHaveLength(2);
    expect(result.rows[0]).toEqual({
      name: "tokyo-edge-01",
      host: "203.0.113.10",
      port: 22,
      username: "root",
      authStrategy: "ca",
      tags: ["jp", "edge"],
      groups: ["prod-jp", "edge"],
      proxyEnabled: true,
      remark: "Primary Tokyo relay",
    });
    expect(result.rows[1]).toEqual({
      name: "homelab-nas",
      host: "10.0.10.20",
      port: 22,
      username: "admin",
      authStrategy: "ca",
      tags: ["homelab", "storage"],
      groups: ["homelab"],
      proxyEnabled: false,
      remark: "Pure SSH host without proxy",
    });
  });

  it("rejects missing required headers", () => {
    const result = parseHostCsv("foo,bar\na,b");
    expect(result.rows).toEqual([]);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]!.line).toBe(1);
  });

  it("reports duplicate names, duplicate targets, and invalid ports per row", () => {
    const csv = [
      "name,host,port,username",
      "node-a,203.0.113.1,22,root",
      "node-a,203.0.113.2,22,root",
      "node-b,203.0.113.1,22,root",
      "node-c,203.0.113.3,70000,root",
      'node-d,"bad host;rm -rf /",22,root',
    ].join("\n");
    const result = parseHostCsv(csv);
    expect(result.rows).toHaveLength(1);
    expect(result.rows[0]!.name).toBe("node-a");
    expect(result.errors.map((e) => e.line)).toEqual([3, 4, 5, 6]);
  });

  it("defaults proxyEnabled to false for pure SSH onboarding", () => {
    const result = parseHostCsv("name,host\nbastion-01,198.51.100.5");
    expect(result.errors).toEqual([]);
    expect(result.rows[0]!.proxyEnabled).toBe(false);
    expect(result.rows[0]!.port).toBe(22);
    expect(result.rows[0]!.username).toBe("root");
  });
});
