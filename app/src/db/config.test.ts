import { resolveDatabaseConfig } from "@blossom/database/driver";
import { describe, expect, it } from "vitest";

import { DatabaseDriver } from "@/lib/env-schema";

describe("resolveDatabaseConfig", () => {
  it("always resolves to node-postgres with the configured DATABASE_URL", () => {
    expect(
      resolveDatabaseConfig({
        databaseUrl: "postgresql://database.example/blossom",
      }),
    ).toEqual({
      connectionString: "postgresql://database.example/blossom",
      driver: DatabaseDriver.NodePg,
    });
  });
});
