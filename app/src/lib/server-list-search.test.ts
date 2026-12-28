import { describe, expect, it } from "vitest";

import {
  searchToServerListFilter,
  serverListSearchSchema,
} from "./server-list-search";

describe("serverListSearchSchema", () => {
  it("accepts an empty search", () => {
    expect(serverListSearchSchema.parse({})).toEqual({});
  });

  it("drops garbage and blank queries instead of throwing", () => {
    const parsed = serverListSearchSchema.parse({
      q: "   ",
      role: "invalid",
      traffic: "everything",
      sort: "magic",
    });
    expect(parsed).toEqual({});
  });

  it("keeps every valid query, role, filter and sort value", () => {
    expect(serverListSearchSchema.parse({ q: "  tokyo  " }).q).toBe("tokyo");
    expect(serverListSearchSchema.parse({ role: "proxy" }).role).toBe("proxy");
    expect(serverListSearchSchema.parse({ role: "ssh_only" }).role).toBe(
      "ssh_only",
    );
    expect(serverListSearchSchema.parse({ traffic: "alerts" }).traffic).toBe(
      "alerts",
    );
    expect(serverListSearchSchema.parse({ traffic: "no_quota" }).traffic).toBe(
      "no_quota",
    );
    expect(serverListSearchSchema.parse({ sort: "usage" }).sort).toBe("usage");
  });
});

describe("searchToServerListFilter", () => {
  it("defaults to every server in the list's own order", () => {
    expect(searchToServerListFilter({})).toEqual({
      q: "",
      role: "all",
      traffic: "all",
      sort: "default",
    });
  });

  it("passes valid controls through", () => {
    expect(
      searchToServerListFilter({
        q: "hk",
        role: "ssh_only",
        traffic: "suspended",
        sort: "usage",
      }),
    ).toEqual({
      q: "hk",
      role: "ssh_only",
      traffic: "suspended",
      sort: "usage",
    });
  });
});
