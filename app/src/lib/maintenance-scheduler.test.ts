import { describe, expect, it, vi } from "vitest";

import {
  createMaintenanceScheduler,
  MAINTENANCE_QUEUES,
  MAINTENANCE_SCHEDULES,
  type MaintenanceJobRunners,
  type PgBossLike,
} from "./maintenance-scheduler";

function createFakeBoss() {
  const workers = new Map<string, () => Promise<void>>();
  const boss: PgBossLike = {
    start: vi.fn(async () => undefined),
    stop: vi.fn(async () => undefined),
    createQueue: vi.fn(async () => undefined),
    schedule: vi.fn(async () => undefined),
    work: vi.fn(async (name, handler) => {
      workers.set(name, handler);
      return `worker-${name}`;
    }),
    on: vi.fn(),
  };
  return { boss, workers };
}

function createFakeRunners(): MaintenanceJobRunners {
  return {
    serverMetrics: vi.fn(async () => undefined),
    managedRollouts: vi.fn(async () => undefined),
    serverTraffic: vi.fn(async () => undefined),
    certificates: vi.fn(async () => undefined),
  };
}

describe("maintenance-scheduler", () => {
  it("creates, schedules, and registers workers for all four maintenance queues", async () => {
    const { boss, workers } = createFakeBoss();
    const runners = createFakeRunners();

    const handle = await createMaintenanceScheduler({
      connectionString: "postgresql://localhost:5432/blossom",
      createBoss: () => boss,
      runners,
    });

    expect(boss.start).toHaveBeenCalledTimes(1);
    expect(boss.createQueue).toHaveBeenCalledTimes(MAINTENANCE_SCHEDULES.length);
    expect(boss.schedule).toHaveBeenCalledTimes(MAINTENANCE_SCHEDULES.length);
    expect(boss.work).toHaveBeenCalledTimes(MAINTENANCE_SCHEDULES.length);

    for (const { queue, cron } of MAINTENANCE_SCHEDULES) {
      expect(boss.createQueue).toHaveBeenCalledWith(queue);
      expect(boss.schedule).toHaveBeenCalledWith(queue, cron);
    }

    await workers.get(MAINTENANCE_QUEUES.serverMetrics)!();
    await workers.get(MAINTENANCE_QUEUES.managedRollouts)!();
    await workers.get(MAINTENANCE_QUEUES.serverTraffic)!();
    await workers.get(MAINTENANCE_QUEUES.certificates)!();

    expect(runners.serverMetrics).toHaveBeenCalledTimes(1);
    expect(runners.managedRollouts).toHaveBeenCalledTimes(1);
    expect(runners.serverTraffic).toHaveBeenCalledTimes(1);
    expect(runners.certificates).toHaveBeenCalledTimes(1);

    await handle.stop();
    expect(boss.stop).toHaveBeenCalledWith({ graceful: true });
  });
});
