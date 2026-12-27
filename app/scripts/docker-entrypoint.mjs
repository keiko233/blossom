import { createRequire } from "node:module";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";

const MIGRATION_ADVISORY_LOCK_KEY = "728394728394";
const DEFAULT_MAX_ATTEMPTS = 5;
const DEFAULT_BASE_DELAY_MS = 1_000;

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(__dirname, "..");

function resolveRuntimeModule(specifier) {
  const candidates = [
    path.join(appRoot, ".output/server/package.json"),
    path.join(appRoot, "package.json"),
  ];
  for (const pkgPath of candidates) {
    try {
      const req = createRequire(pkgPath);
      return req.resolve(specifier);
    } catch {
      // Try next resolution root.
    }
  }
  return specifier;
}

async function loadMigrateDeps() {
  const bundledPath = path.join(__dirname, "docker-migrate-deps.mjs");
  try {
    return await import(pathToFileURL(bundledPath).href);
  } catch (error) {
    if (error?.code !== "ERR_MODULE_NOT_FOUND") {
      throw error;
    }
  }

  const pgMod = await import(pathToFileURL(resolveRuntimeModule("pg")).href);
  const Client = pgMod.Client ?? pgMod.default?.Client;
  const drizzleNodePg = await import(
    pathToFileURL(resolveRuntimeModule("drizzle-orm/node-postgres")).href
  );
  const migratorMod = await import(
    pathToFileURL(resolveRuntimeModule("drizzle-orm/node-postgres/migrator"))
      .href
  );
  return {
    Client,
    drizzle: drizzleNodePg.drizzle,
    migrate: migratorMod.migrate,
  };
}

async function runAutoMigrate() {
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) {
    throw new Error("AUTO_MIGRATE=true requires DATABASE_URL to be set");
  }

  const { Client, drizzle, migrate } = await loadMigrateDeps();

  const migrationsFolder = path.resolve(
    process.env.MIGRATIONS_FOLDER ?? path.join(appRoot, "drizzle"),
  );

  for (let attempt = 1; attempt <= DEFAULT_MAX_ATTEMPTS; attempt += 1) {
    const client = new Client({ connectionString: databaseUrl });
    let lockAcquired = false;
    try {
      await client.connect();
      await client.query("SELECT pg_advisory_lock($1::bigint)", [
        MIGRATION_ADVISORY_LOCK_KEY,
      ]);
      lockAcquired = true;

      console.log(
        `[entrypoint] Running Drizzle migrations from ${migrationsFolder}...`,
      );
      const db = drizzle({ client });
      await migrate(db, { migrationsFolder });
      console.log("[entrypoint] Database migrations are up to date.");
      return;
    } catch (error) {
      if (attempt < DEFAULT_MAX_ATTEMPTS) {
        const waitMs = DEFAULT_BASE_DELAY_MS * 2 ** (attempt - 1);
        console.warn(
          `[entrypoint] Migration attempt ${attempt}/${DEFAULT_MAX_ATTEMPTS} failed (${
            error instanceof Error ? error.message : String(error)
          }); retrying in ${waitMs}ms...`,
        );
        await delay(waitMs);
      } else {
        throw error;
      }
    } finally {
      if (lockAcquired) {
        await client
          .query("SELECT pg_advisory_unlock($1::bigint)", [
            MIGRATION_ADVISORY_LOCK_KEY,
          ])
          .catch(() => undefined);
      }
      await client.end().catch(() => undefined);
    }
  }
}

async function main() {
  if (process.env.AUTO_MIGRATE === "true") {
    await runAutoMigrate();
  }

  const serverEntry = path.resolve(appRoot, ".output/server/index.mjs");
  await import(pathToFileURL(serverEntry).href);
}

main().catch((error) => {
  console.error("[entrypoint] Fatal startup error:", error);
  process.exit(1);
});
