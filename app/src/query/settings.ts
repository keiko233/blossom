import { createServerFn } from "@tanstack/react-start";
import { getRequestHeaders } from "@tanstack/react-start/server";
import { eq, sql, type SQLWrapper } from "drizzle-orm";

import { db, dbCached, getDatabaseDriver, type Database } from "@/db";
import { plan } from "@/db/plan-schema";
import { appSetting } from "@/db/settings-schema";
import { fromInput } from "@/lib/admin-audit";
import { adminAudit } from "@/lib/admin-audit-middleware";
import { getAuth, getEnabledSocialProviders } from "@/lib/auth";
import {
  getDatabaseRequest,
  getFreshHyperdriveConnectionString,
  getHyperdriveConnectionString,
} from "@/lib/database-connection";
import { getConfiguredEmailProvider, isEmailEnabled } from "@/lib/email";
import { ensureAdmin } from "@/lib/ensure-admin";
import { getServerEnv } from "@/lib/env";
import {
  detectRuntime,
  readRuntimeMetrics,
  type DeployRuntime,
  type RuntimeMetrics,
  type RuntimeMetricsRequestCf,
} from "@/lib/runtime-info";
import {
  defaultSettings,
  type PublicSettings,
  toPublicSettings,
  updateSettingsSectionSchema,
} from "@/lib/settings";
import { forgetSettings, getSettings } from "@/query/settings-store";

/** TanStack Query key for the admin settings page. */
export const ADMIN_SETTINGS_QUERY_KEY = ["admin", "settings"] as const;

/** TanStack Query key for the user-safe settings (banners, support links). */
export const PUBLIC_SETTINGS_QUERY_KEY = ["settings", "public"] as const;

/**
 * Read-only facts about the deployment for the settings page. Booleans and
 * names only: no keys, secrets, tokens or connection strings.
 */
function detectDeployRuntime(): DeployRuntime {
  return detectRuntime({
    userAgent: typeof navigator === "undefined" ? null : navigator.userAgent,
    env: typeof process === "undefined" ? undefined : process.env,
    hasNodeProcess: typeof process !== "undefined",
  });
}

function readSystemStatus() {
  const env = getServerEnv();
  return {
    appName: env.APP_NAME,
    authUrl: env.BETTER_AUTH_URL,
    emailConfigured: isEmailEnabled(),
    emailProvider: getConfiguredEmailProvider(),
    socialProviders: getEnabledSocialProviders(),
    runtime: detectDeployRuntime(),
    databaseDriver: getDatabaseDriver(),
  };
}

export type SystemStatus = ReturnType<typeof readSystemStatus>;

/** TanStack Query key for the admin settings system performance probe. */
export const SYSTEM_PERFORMANCE_QUERY_KEY = [
  "admin",
  "settings",
  "performance",
] as const;

export interface DatabasePingResult {
  ok: boolean;
  latencyMs: number | null;
}

export interface SystemPerformance {
  runtime: DeployRuntime;
  database: DatabasePingResult;
  databaseCached: DatabasePingResult & { configured: boolean };
  eventLoopLagMs: number | null;
  metrics: RuntimeMetrics;
  measuredAt: string;
}

interface SqlExecutor {
  execute(query: SQLWrapper | string): Promise<unknown>;
}

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

/**
 * Times a `SELECT 1` round-trip. A failed ping is reported as `ok: false` with
 * no latency rather than thrown, so a database hiccup cannot break the page.
 */
async function measureDatabasePing(
  database: Database,
): Promise<DatabasePingResult> {
  const executor = database as unknown as SqlExecutor;
  const start = performance.now();
  try {
    await executor.execute(sql`SELECT 1`);
    return { ok: true, latencyMs: round1(performance.now() - start) };
  } catch {
    return { ok: false, latencyMs: null };
  }
}

/**
 * Approximates event-loop lag by timing a zero-delay timer on runtimes that
 * have a real event loop. Workers runs differently, so it is skipped there.
 */
async function measureEventLoopLag(
  runtime: DeployRuntime,
): Promise<number | null> {
  if (runtime === "cloudflare") return null;
  if (typeof setTimeout !== "function") return null;
  const start = performance.now();
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
  return Math.max(0, round1(performance.now() - start));
}

/**
 * Live performance and runtime telemetry for the settings page. Admin-only,
 * and never returns connection strings, URLs, secrets or raw errors.
 */
export const getSystemPerformance = createServerFn({ method: "GET" }).handler(
  async (): Promise<SystemPerformance> => {
    await ensureAdmin();

    const runtime = detectDeployRuntime();
    const cachedConnection = getHyperdriveConnectionString();
    const freshConnection = getFreshHyperdriveConnectionString();
    const cachedConfigured =
      runtime === "cloudflare"
        ? Boolean(cachedConnection)
        : Boolean(cachedConnection && cachedConnection !== freshConnection);

    let requestCf: RuntimeMetricsRequestCf | undefined;
    try {
      const request = getDatabaseRequest() as
        | { cf?: RuntimeMetricsRequestCf }
        | undefined;
      requestCf = request?.cf;
    } catch {
      requestCf = undefined;
    }

    const metricsEnv: Record<string, unknown> = {
      ...(typeof process === "undefined" ? {} : process.env),
      ...(cachedConfigured ? { HYPERDRIVE: true } : {}),
      ...(freshConnection ? { HYPERDRIVE_FRESH: true } : {}),
    };

    const [database, databaseCached] = await Promise.all([
      measureDatabasePing(db),
      cachedConfigured
        ? measureDatabasePing(dbCached)
        : Promise.resolve<DatabasePingResult>({ ok: false, latencyMs: null }),
    ]);

    const eventLoopLagMs = await measureEventLoopLag(runtime);

    return {
      runtime,
      database,
      databaseCached: { configured: cachedConfigured, ...databaseCached },
      eventLoopLagMs,
      metrics: readRuntimeMetrics({
        runtime,
        env: metricsEnv,
        process: typeof process === "undefined" ? undefined : process,
        requestCf,
      }),
      measuredAt: new Date().toISOString(),
    };
  },
);

export const getAdminSettings = createServerFn({ method: "GET" }).handler(
  async () => {
    await ensureAdmin();
    return {
      settings: await getSettings(),
      status: readSystemStatus(),
    };
  },
);

export type AdminSettingsData = Awaited<ReturnType<typeof getAdminSettings>>;

export const updateSettingsSection = createServerFn({ method: "POST" })
  .middleware([
    adminAudit("settings.update", {
      targetType: "setting",
      targetId: fromInput("section"),
    }),
  ])
  .validator(updateSettingsSectionSchema)
  .handler(async ({ data }) => {
    const session = await ensureAdmin();

    if (data.section === "trial" && data.values.planId) {
      const [planRow] = await db
        .select({ id: plan.id })
        .from(plan)
        .where(eq(plan.id, data.values.planId));
      if (!planRow) {
        throw new Error("Plan not found");
      }
    }

    await db
      .insert(appSetting)
      .values({
        key: data.section,
        value: data.values,
        updatedById: session.user.id,
      })
      .onConflictDoUpdate({
        target: appSetting.key,
        set: {
          value: data.values,
          updatedById: session.user.id,
          updatedAt: new Date(),
        },
      });
    forgetSettings();
    return { section: data.section };
  });

/**
 * The settings clients may see, for signed-out and signed-in viewers alike.
 * Admin-only values (domain allow-list, trial plan, output tuning) never leave
 * this function; the notice and maintenance flag are only reported to a
 * signed-in viewer. Falls back to the defaults if the settings cannot be read,
 * so a settings problem cannot take the sign-in page down (registration rules
 * themselves are enforced server-side, not by this value).
 */
export const getPublicSettings = createServerFn({ method: "GET" }).handler(
  async (): Promise<PublicSettings> => {
    let settings;
    try {
      settings = await getSettings();
    } catch (error) {
      console.error("[settings] could not read settings", error);
      settings = defaultSettings();
    }
    const session = await getAuth().api.getSession({
      headers: getRequestHeaders(),
    });
    return toPublicSettings(settings, { signedIn: Boolean(session) });
  },
);
