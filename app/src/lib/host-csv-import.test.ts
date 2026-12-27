import { describe, expect, it } from "vitest";

import {
  HOST_CSV_TEMPLATE,
  normalizeGroupSlug,
  parseHostCsv,
} from "./host-csv-import";

describe("parseHostCsv", () => {
  it("parses the built-in template cleanly", () => {
    const result = parseHostCsv(HOST_CSV_TEMPLATE);
    expect(result.errors).toEqual([]);
    expect(result.rows).toHaveLength(2);
    expect(result.rows[0]).toMatchObject({
      name: "tokyo-edge-01",
      host: "203.0.113.10",
      port: 22,
      username: "root",
      authStrategy: "static_key",
      tags: ["jp", "edge"],
      groups: ["prod_tokyo"],
      proxyEnabled: false,
    });
    expect(result.rows[1]).toMatchObject({
      name: "sg-proxy-01",
      port: 2222,
      proxyEnabled: true,
      groups: ["prod_sg", "proxy_nodes"],
    });
  });

  it("rejects CSV missing required headers", () => {
    const result = parseHostCsv("foo,bar\n1,2");
    expect(result.rows).toHaveLength(0);
    expect(result.errors[0]?.message).toContain("name");
  });

  it("rejects duplicate names and duplicate host:port targets", () => {
    const csv = [
      "name,host,port",
      "node-a,198.51.100.1,22",
      "node-a,198.51.100.2,22",
      "node-b,198.51.100.1,22",
    ].join("\n");
    const result = parseHostCsv(csv);
    expect(result.rows).toHaveLength(1);
    expect(result.errors).toHaveLength(2);
  });

  it("rejects CLI option-injection hosts starting with hyphen", () => {
    const csv = "name,host\nbad,-oProxyCommand=id";
    const result = parseHostCsv(csv);
    expect(result.rows).toHaveLength(0);
    expect(result.errors[0]?.message).toContain("host");
  });

  it("accepts both static_key (default) and legacy ca authStrategy", () => {
    const csv =
      "name,host,authStrategy\nnode-a,198.51.100.1,static_key\nnode-b,198.51.100.2,ca";
    const result = parseHostCsv(csv);
    expect(result.errors).toEqual([]);
    expect(result.rows[0]?.authStrategy).toBe("static_key");
    expect(result.rows[1]?.authStrategy).toBe("ca");
  });

  it("rejects reserved Ansible group slugs and unterminated quotes", () => {
    expect(normalizeGroupSlug("all")).toBeNull();
    expect(normalizeGroupSlug("ungrouped")).toBeNull();
    expect(normalizeGroupSlug("localhost")).toBeNull();
    expect(normalizeGroupSlug("prod-tokyo")).toBe("prod_tokyo");

    const badQuote = 'name,host\n"unterminated,198.51.100.1';
    const result = parseHostCsv(badQuote);
    expect(result.rows).toHaveLength(0);
    expect(result.errors[0]?.message).toContain("Unterminated");
  });

  it("rejects invalid boolean and non-integer port values", () => {
    const csv = [
      "name,host,port,proxyEnabled",
      "a,198.51.100.1,0x16,false",
      "b,198.51.100.2,22,tru",
    ].join("\n");
    const result = parseHostCsv(csv);
    expect(result.rows).toHaveLength(0);
    expect(result.errors).toHaveLength(2);
  });
});
