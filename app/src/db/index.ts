import { createDatabaseManager } from "@blossom/database/server";

import { getServerEnv } from "@/lib/env";

export type { Database } from "@blossom/database/server";

const manager = createDatabaseManager({
  getConfig: () => ({
    databaseUrl: getServerEnv().DATABASE_URL,
  }),
});

export const { db, getDatabaseDriver } = manager;

/** Alias kept for read-heavy queries; backed by the shared node-postgres pool. */
export const dbCached = db;
