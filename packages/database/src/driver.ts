export const DatabaseDriver = {
  NodePg: "node-postgres",
} as const;
export type DatabaseDriver =
  (typeof DatabaseDriver)[keyof typeof DatabaseDriver];

export function supportsInteractiveTransactions(
  _driver: DatabaseDriver = DatabaseDriver.NodePg,
): boolean {
  return true;
}

export function resolveDatabaseConfig(options: {
  databaseUrl: string;
}): { connectionString: string; driver: DatabaseDriver } {
  return {
    connectionString: options.databaseUrl,
    driver: DatabaseDriver.NodePg,
  };
}
