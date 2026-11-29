import type { SshJobStatus } from "@blossom/contracts/ssh";
import { describe, expect, it } from "vitest";

import {
  canTransitionSshJob,
  isTerminalSshJobStatus,
  runSshJob,
  SshJobError,
  type SshJobStore,
} from "./ssh-job-runner";
import {
  type OperationLeaseStore,
  ServerOperationLockedError,
} from "./ssh-operation-lock";

interface MemoryJob {
  status: SshJobStatus;
  stage?: string | null;
  progressPayload?: unknown;
  errorCode?: string | null;
  errorMessage?: string | null;
}

function memoryJobs(): SshJobStore & { jobs: Map<string, MemoryJob> } {
  const jobs = new Map<string, MemoryJob>();
  return {
    jobs,
    async create(input) {
      jobs.set(input.id, { status: "queued" });
    },
    async transition(id, to, patch) {
      const job = jobs.get(id);
      if (!job || !canTransitionSshJob(job.status, to)) return false;
      Object.assign(job, patch, { status: to });
      return true;
    },
    async progress(id, progress) {
      const job = jobs.get(id);
      if (!job || job.status !== "running") return false;
      job.stage = progress.stage;
      job.progressPayload = progress.payload;
      return true;
    },
  };
}

function leases(free = true): OperationLeaseStore {
  return {
    acquire: async () => free,
    renew: async () => true,
    release: async () => undefined,
  };
}

describe("job state machine", () => {
  it("allows only forward transitions", () => {
    expect(canTransitionSshJob("queued", "running")).toBe(true);
    expect(canTransitionSshJob("running", "rolled_back")).toBe(true);
    expect(canTransitionSshJob("succeeded", "running")).toBe(false);
    expect(canTransitionSshJob("queued", "succeeded")).toBe(false);
    expect(canTransitionSshJob("failed", "succeeded")).toBe(false);
    expect(isTerminalSshJobStatus("rolled_back")).toBe(true);
    expect(isTerminalSshJobStatus("running")).toBe(false);
  });
});

describe("runSshJob", () => {
  it("records queued -> running -> succeeded with progress", async () => {
    const jobs = memoryJobs();
    const outcome = await runSshJob(
      { jobs, leases: leases(), newId: () => "job-1" },
      { serverId: "srv-1", kind: "security_audit", userId: "usr-1" },
      async (context) => {
        await context.progress("probing", { step: 1 });
        expect(jobs.jobs.get("job-1")).toMatchObject({
          status: "running",
          stage: "probing",
        });
        return { ok: true };
      },
    );
    expect(outcome).toEqual({
      jobId: "job-1",
      status: "succeeded",
      result: { ok: true },
    });
    expect(jobs.jobs.get("job-1")?.status).toBe("succeeded");
  });

  it("records rolled_back for a verified rollback and hides raw errors", async () => {
    const jobs = memoryJobs();
    const rolledBack = await runSshJob(
      { jobs, leases: leases(), newId: () => "job-2" },
      {
        serverId: "srv-1",
        kind: "hardening_apply",
        userId: "usr-1",
        lockOperationType: "hardening",
      },
      async () => {
        throw new SshJobError(
          "verify_mismatch",
          "Effective state differs",
          "rolled_back",
        );
      },
    );
    expect(rolledBack).toMatchObject({
      status: "rolled_back",
      errorCode: "verify_mismatch",
    });
    const failed = await runSshJob(
      { jobs, leases: leases(), newId: () => "job-3" },
      { serverId: "srv-1", kind: "firewall_apply", userId: "usr-1" },
      async () => {
        throw new Error("stderr: password=hunter2");
      },
    );
    expect(failed).toMatchObject({
      status: "failed",
      errorCode: "internal",
      errorMessage: "The SSH operation failed",
    });
    expect(JSON.stringify([...jobs.jobs.values()])).not.toContain("hunter2");
  });

  it("refuses to start while another operation holds the lease", async () => {
    const jobs = memoryJobs();
    await expect(
      runSshJob(
        { jobs, leases: leases(false), newId: () => "job-4" },
        {
          serverId: "srv-1",
          kind: "firewall_apply",
          userId: "usr-1",
          lockOperationType: "firewall",
        },
        async () => "never",
      ),
    ).rejects.toBeInstanceOf(ServerOperationLockedError);
    expect(jobs.jobs.size).toBe(0);
  });
});
