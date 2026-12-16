import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  created: [] as string[],
}));

vi.mock("@/lib/env", () => ({
  getServerEnv: () => ({ DATABASE_URL: "postgresql://localhost/test" }),
}));
vi.mock("drizzle-orm/node-postgres", () => ({
  drizzle: (connectionString: string) => {
    state.created.push(connectionString);
    const id = state.created.length;
    return {
      id,
      connectionString,
      select() {
        return this.id;
      },
    };
  },
}));

describe("database lifecycle", () => {
  beforeEach(() => {
    vi.resetModules();
    state.created = [];
  });

  it("creates nothing during import and reuses the shared Node database", async () => {
    const { db, dbCached, getDatabaseDriver } = await import("./index");
    expect(state.created).toHaveLength(0);
    expect(db.select()).toBe(1);
    expect(db.select()).toBe(1);
    expect(dbCached.select()).toBe(1);
    expect(getDatabaseDriver()).toBe("node-postgres");
    expect(state.created).toEqual(["postgresql://localhost/test"]);
  });
});
