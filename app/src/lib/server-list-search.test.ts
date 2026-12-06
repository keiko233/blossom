import { describe, expect, it } from "vitest";

import {
  searchToServerListFilter,
  serverListSearchSchema,
} from "./server-list-search";

describe("serverListSearchSchema", () => {
  it("accepts an empty search", () => {
    expect(serverListSearchSchema.parse({})).toEqual({});
  });

  it("drops garbage instead of throwing", () => {
    const parsed = serverListSearchSchema.parse({
      traffic: "everything",
      sort: "magic",
    });
    expect(parsed).toEqual({});
  });

  it("keeps every valid filter and sort value", () => {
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
      traffic: "all",
      sort: "default",
    });
  });

  it("passes valid controls through", () => {
    expect(
      searchToServerListFilter({ traffic: "suspended", sort: "usage" }),
    ).toEqual({ traffic: "suspended", sort: "usage" });
  });
});
