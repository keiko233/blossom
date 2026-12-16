import PgBoss from "pg-boss";

import { pruneAutomationJobHistory } from "@/lib/automation-queue";
import { advanceCertificateIssuance } from "@/lib/certificate-issuance";
import { getServerEnv } from "@/lib/env";
import { dispatchManagedRolloutThroughHub } from "@/lib/managed-rollout-dispatch";
import { sweepManagedRollouts } from "@/lib/managed-rollout-runtime";
import { pruneServerHostTrafficLedger } from "@/query/server-host-traffic";
import { pruneServerMetricHistory } from "@/query/server-metric-store";
import { sweepServerTrafficPeriods } from "@/query/server-traffic-store";

export const MAINTENANCE_QUEUES = {
  serverMetrics: "maintenance.server-metrics",
  managedRollouts: "maintenance.managed-rollouts",
  serverTraffic: "maintenance.server-traffic",
  certificates: "maintenance.certificates",
  automationRetention: "maintenance.automation-retention",
} as const;

export type MaintenanceQueueName =
  (typeof MAINTENANCE_QUEUES)[keyof typeof MAINTENANCE_QUEUES];

export const MAINTENANCE_SCHEDULES: ReadonlyArray<{
  queue: MaintenanceQueueName;
  cron: string;
}> = [
  { queue: MAINTENANCE_QUEUES.serverMetrics, cron: "*/5 * * * *" },
  { queue: MAINTENANCE_QUEUES.managedRollouts, cron: "* * * * *" },
  { queue: MAINTENANCE_QUEUES.serverTraffic, cron: "*/5 * * * *" },
  { queue: MAINTENANCE_QUEUES.certificates, cron: "*/15 * * * *" },
  { queue: MAINTENANCE_QUEUES.automationRetention, cron: "0 3 * * *" },
];

export interface MaintenanceJobRunners {
  serverMetrics: () => Promise<void>;
  managedRollouts: () => Promise<void>;
  serverTraffic: () => Promise<void>;
  certificates: () => Promise<void>;
  automationRetention?: () => Promise<void>;
}

const defaultRunners: MaintenanceJobRunners = {
  async serverMetrics() {
    await pruneServerMetricHistory({
      now: Date.now(),
      batchSize: 1_000,
      maxBatches: 10,
    });
  },
  async managedRollouts() {
    const swept = await sweepManagedRollouts({ limit: 10, now: new Date() });
    if (!swept.activationDisabled && swept.followUps.length > 0) {
      await dispatchManagedRolloutThroughHub(swept.followUps);
    }
  },
  async serverTraffic() {
    const now = new Date();
    await sweepServerTrafficPeriods({ limit: 50, now });
    try {
      await pruneServerHostTrafficLedger({
        now,
        batchSize: 1_000,
        maxBatches: 2,
      });
    } catch (error) {
      console.warn(
        `[maintenance-scheduler] host traffic prune failed: ${
          error instanceof Error ? error.message : "unknown error"
        }`,
      );
    }
  },
  async certificates() {
    await advanceCertificateIssuance();
  },
  async automationRetention() {
    await pruneAutomationJobHistory();
  },
};

export interface PgBossLike {
  start(): Promise<unknown>;
  stop(options?: { graceful?: boolean }): Promise<void>;
  createQueue(name: string): Promise<void>;
  schedule(name: string, cron: string, data?: object): Promise<void>;
  work(name: string, handler: () => Promise<void>): Promise<string>;
  on(event: "error", listener: (error: Error) => void): unknown;
}

export interface MaintenanceSchedulerHandle {
  boss: PgBossLike;
  stop: () => Promise<void>;
}

export async function runMaintenanceJob(
  queue: MaintenanceQueueName,
  runners: MaintenanceJobRunners = defaultRunners,
): Promise<void> {
  switch (queue) {
    case MAINTENANCE_QUEUES.serverMetrics:
      await runners.serverMetrics();
      return;
    case MAINTENANCE_QUEUES.managedRollouts:
      await runners.managedRollouts();
      return;
    case MAINTENANCE_QUEUES.serverTraffic:
      await runners.serverTraffic();
      return;
    case MAINTENANCE_QUEUES.certificates:
      await runners.certificates();
      return;
    case MAINTENANCE_QUEUES.automationRetention:
      await (runners.automationRetention?.() ?? defaultRunners.automationRetention?.());
      return;
  }
}

export async function createMaintenanceScheduler(options: {
  connectionString: string;
  createBoss?: (connectionString: string) => PgBossLike;
  runners?: MaintenanceJobRunners;
}): Promise<MaintenanceSchedulerHandle> {
  const runners = options.runners ?? defaultRunners;
  const boss =
    options.createBoss?.(options.connectionString) ??
    new PgBoss({
      connectionString: options.connectionString,
      schema: "pgboss",
      schedule: true,
    });

  boss.on("error", (error: Error) => {
    console.error("[maintenance-scheduler] pg-boss error:", error.message);
  });

  await boss.start();

  for (const { queue, cron } of MAINTENANCE_SCHEDULES) {
    await boss.createQueue(queue);
    await boss.schedule(queue, cron);
    await boss.work(queue, async () => {
      try {
        await runMaintenanceJob(queue, runners);
      } catch (error) {
        console.error(
          `[maintenance-scheduler] job ${queue} failed:`,
          error instanceof Error ? error.message : error,
        );
        throw error;
      }
    });
  }

  return {
    boss,
    stop: async () => {
      await boss.stop({ graceful: true });
    },
  };
}

let activeScheduler: Promise<MaintenanceSchedulerHandle | null> | undefined;
let shutdownHookRegistered = false;

/**
 * Starts the PostgreSQL-backed pg-boss maintenance scheduler once per Node
 * process. Safe to call repeatedly; disabled when `MAINTENANCE_SCHEDULER_ENABLED`
 * is `false` or during unit test runs.
 */
export function ensureMaintenanceSchedulerStarted(): Promise<MaintenanceSchedulerHandle | null> {
  if (activeScheduler) return activeScheduler;

  if (process.env.VITEST || process.env.NODE_ENV === "test") {
    activeScheduler = Promise.resolve(null);
    return activeScheduler;
  }

  const env = getServerEnv();
  if (!env.MAINTENANCE_SCHEDULER_ENABLED) {
    activeScheduler = Promise.resolve(null);
    return activeScheduler;
  }

  activeScheduler = createMaintenanceScheduler({
    connectionString: env.DATABASE_URL,
  })
    .then((handle) => {
      if (!shutdownHookRegistered && typeof process !== "undefined") {
        shutdownHookRegistered = true;
        const shutdown = () => {
          void handle.stop().catch(() => undefined);
        };
        process.once("SIGTERM", shutdown);
        process.once("SIGINT", shutdown);
      }
      return handle;
    })
    .catch((error) => {
      console.error(
        "[maintenance-scheduler] failed to start pg-boss:",
        error instanceof Error ? error.message : error,
      );
      activeScheduler = undefined;
      return null;
    });

  return activeScheduler;
}

export async function stopMaintenanceScheduler(): Promise<void> {
  const pending = activeScheduler;
  activeScheduler = undefined;
  const handle = await pending;
  if (handle) {
    await handle.stop();
  }
}
