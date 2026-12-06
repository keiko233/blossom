import { describe, expect, it, vi } from "vitest";

import {
  handleServerTrafficMaintenance,
  type ServerTrafficMaintenanceDependencies,
} from "@/routes/api/maintenance/server-traffic";

const TOKEN = "test-maintenance-token";

function dependencies(
  overrides: Partial<ServerTrafficMaintenanceDependencies> = {},
): ServerTrafficMaintenanceDependencies {
  return {
    token: () => TOKEN,
    sweep: vi.fn(async () => ({
      scanned: 3,
      rolled: 2,
      resumedServerIds: ["srv-a", "srv-b"],
      notifiedServerIds: ["srv-a", "srv-b", "srv-transit"],
      errors: 0,
    })),
    prune: vi.fn(async () => 12),
    ...overrides,
  };
}

function request(
  authorization?: string,
  query = "",
  method: "GET" | "POST" = "POST",
) {
  return new Request(
    `https://panel.example.com/api/maintenance/server-traffic${query}`,
    {
      method,
      headers: authorization ? { authorization } : {},
    },
  );
}

describe("server traffic maintenance", () => {
  it("is disabled when no token is configured", async () => {
    const response = await handleServerTrafficMaintenance(
      request(`Bearer ${TOKEN}`),
      dependencies({ token: () => undefined }),
    );
    expect(response.status).toBe(503);
    expect(response.headers.get("cache-control")).toBe("no-store");
  });

  it("requires the exact bearer token before sweeping", async () => {
    const deps = dependencies();
    expect((await handleServerTrafficMaintenance(request(), deps)).status).toBe(
      401,
    );
    expect(
      (
        await handleServerTrafficMaintenance(
          request("Bearer wrong-maintenance-token"),
          deps,
        )
      ).status,
    ).toBe(401);
    expect(deps.sweep).not.toHaveBeenCalled();
  });

  it("authorizes both GET and POST with the same token", async () => {
    for (const method of ["GET", "POST"] as const) {
      const deps = dependencies();
      const response = await handleServerTrafficMaintenance(
        request(`Bearer ${TOKEN}`, "", method),
        deps,
      );
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(deps.sweep).toHaveBeenCalledWith({
        limit: 50,
        now: expect.any(Date),
      });
    }
  });

  it("clamps the bounded limit and reports counts without server ids", async () => {
    const deps = dependencies();
    const response = await handleServerTrafficMaintenance(
      request(`Bearer ${TOKEN}`, "?limit=999999"),
      deps,
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const payload = await response.json();
    expect(payload).toEqual({
      scanned: 3,
      rolled: 2,
      resumed: 2,
      notified: 3,
      errors: 0,
      pruned: 12,
      limit: 200,
    });
    expect(JSON.stringify(payload)).not.toContain("srv-");
    expect(deps.sweep).toHaveBeenCalledWith({
      limit: 200,
      now: expect.any(Date),
    });

    const fallback = dependencies();
    await handleServerTrafficMaintenance(
      request(`Bearer ${TOKEN}`, "?limit=0"),
      fallback,
    );
    expect(fallback.sweep).toHaveBeenCalledWith({
      limit: 50,
      now: expect.any(Date),
    });
  });

  it("prunes the bounded host traffic ledger after the sweep", async () => {
    const deps = dependencies();
    const response = await handleServerTrafficMaintenance(
      request(`Bearer ${TOKEN}`),
      deps,
    );
    expect(response.status).toBe(200);
    expect(deps.prune).toHaveBeenCalledWith({
      now: expect.any(Date),
      batchSize: 1_000,
      maxBatches: 2,
    });
  });

  it("reports the sweep even when pruning fails", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const deps = dependencies({
      prune: vi.fn(async () => {
        throw new Error("ledger unavailable");
      }),
    });
    const response = await handleServerTrafficMaintenance(
      request(`Bearer ${TOKEN}`),
      deps,
    );
    expect(response.status).toBe(200);
    const payload = await response.json();
    expect(payload).toMatchObject({ scanned: 3, rolled: 2, pruned: 0 });
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });
});
