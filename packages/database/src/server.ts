import {
  drizzle as drizzleNodePg,
  type NodePgDatabase,
} from "drizzle-orm/node-postgres";

import { DatabaseDriver, resolveDatabaseConfig } from "./driver";

export type Database = NodePgDatabase;

type DatabaseConfig = Parameters<typeof resolveDatabaseConfig>[0];

export function createDatabaseManager(options: {
  getConfig: () => DatabaseConfig;
}) {
  function createDatabase() {
    const config = resolveDatabaseConfig(options.getConfig());
    const db: Database = drizzleNodePg(config.connectionString);
    return { db, driver: config.driver };
  }
  type Instance = ReturnType<typeof createDatabase>;
  let shared: Instance | undefined;
  function current(): Instance {
    return (shared ??= createDatabase());
  }
  const db: Database = new Proxy({} as Database, {
    get(_target, key) {
      const database = current().db;
      const value = Reflect.get(database, key, database);
      return typeof value === "function" ? value.bind(database) : value;
    },
  });
  return {
    db,
    getDatabaseDriver: () => DatabaseDriver.NodePg,
  };
}
