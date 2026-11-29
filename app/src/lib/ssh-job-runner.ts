import type { SshJobStatus } from "@blossom/contracts/ssh";
import { and, eq, inArray } from "drizzle-orm";
import { randomUUID } from "node:crypto";

import type { Database } from "@/db";
import { type ServerSshJob, serverSshJob } from "@/db/ssh-schema";
import {
  type OperationLeaseStore,
  withServerOperationLease,
} from "@/lib/ssh-operation-lock";

/**
 * Structured lifecycle of a long-running SSH job:
 *
 *   queued -> running -> succeeded | failed | rolled_back
 *   queued | running -> cancelled
 *
 * Every transition is a single conditional UPDATE guarded by the current
 * status, so concurrent writers cannot resurrect a finished job on
 * `neon-http`. Progress payloads are metadata only: never command output
 * that could carry secrets, and never the enrollment grant.
 */

export const SSH_JOB_KINDS = [
  "security_audit",
  "hardening_apply",
  "firewall_apply",
  "firewall_sync_node_ports",
  "agent_install",
] as const;
export type SshJobKind = (typeof SSH_JOB_KINDS)[number];

const TERMINAL: readonly SshJobStatus[] = [
  "succeeded",
  "failed",
  "cancelled",
  "rolled_back",
];

const TRANSITIONS: Record<SshJobStatus, readonly SshJobStatus[]> = {
  queued: ["running", "cancelled"],
  running: ["succeeded", "failed", "rolled_back", "cancelled"],
  succeeded: [],
  failed: [],
  cancelled: [],
  rolled_back: [],
};

export function canTransitionSshJob(
  from: SshJobStatus,
  to: SshJobStatus,
): boolean {
  return TRANSITIONS[from].includes(to);
}

export function isTerminalSshJobStatus(status: SshJobStatus): boolean {
  return TERMINAL.includes(status);
}

/** Allowed predecessor statuses of `to`, used as the UPDATE guard. */
function predecessorsOf(to: SshJobStatus): SshJobStatus[] {
  return (Object.keys(TRANSITIONS) as SshJobStatus[]).filter((from) =>
    TRANSITIONS[from].includes(to),
  );
}

/** A failure the job reports with a stable code and a safe message. */
export class SshJobError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status: "failed" | "rolled_back" = "failed",
  ) {
    super(message);
    this.name = "SshJobError";
  }
}

export interface SshJobProgress {
  stage: string;
  payload?: unknown;
}

export interface SshJobStore {
  create(input: {
    id: string;
    serverId: string;
    kind: SshJobKind;
    createdByUserId: string | null;
  }): Promise<void>;
  transition(
    id: string,
    to: SshJobStatus,
    patch: {
      stage?: string | null;
      progressPayload?: unknown;
      errorCode?: string | null;
      errorMessage?: string | null;
      startedAt?: Date;
      completedAt?: Date;
    },
  ): Promise<boolean>;
  progress(id: string, progress: SshJobProgress): Promise<boolean>;
}

export function createSshJobStore(database: Database): SshJobStore {
  return {
    async create(input) {
      await database.insert(serverSshJob).values({
        id: input.id,
        serverId: input.serverId,
        kind: input.kind,
        status: "queued",
        createdByUserId: input.createdByUserId,
      });
    },
    async transition(id, to, patch) {
      const rows = await database
        .update(serverSshJob)
        .set({ status: to, ...patch })
        .where(
          and(
            eq(serverSshJob.id, id),
            inArray(serverSshJob.status, predecessorsOf(to)),
          ),
        )
        .returning({ id: serverSshJob.id });
      return rows.length === 1;
    },
    async progress(id, progress) {
      const rows = await database
        .update(serverSshJob)
        .set({
          stage: progress.stage,
          progressPayload: progress.payload ?? null,
        })
        .where(and(eq(serverSshJob.id, id), eq(serverSshJob.status, "running")))
        .returning({ id: serverSshJob.id });
      return rows.length === 1;
    },
  };
}

export async function getSshJob(
  database: Database,
  jobId: string,
): Promise<ServerSshJob | null> {
  const [row] = await database
    .select()
    .from(serverSshJob)
    .where(eq(serverSshJob.id, jobId))
    .limit(1);
  return row ?? null;
}

export interface SshJobContext {
  jobId: string;
  /** Aborted when the server's operation lease is lost. */
  signal: AbortSignal;
  progress(stage: string, payload?: unknown): Promise<void>;
}

export interface RunSshJobInput {
  serverId: string;
  kind: SshJobKind;
  userId: string | null;
  /** When set, the job holds the server's operation lease while it runs. */
  lockOperationType?: string;
}

export interface RunSshJobDependencies {
  jobs: SshJobStore;
  leases: OperationLeaseStore;
  now?: () => Date;
  newId?: () => string;
}

export type SshJobOutcome<T> =
  | { jobId: string; status: "succeeded"; result: T }
  | {
      jobId: string;
      status: "failed" | "rolled_back";
      errorCode: string;
      errorMessage: string;
    };

/** Normalized, secret-free error text stored on the job. */
function jobErrorOf(error: unknown): {
  code: string;
  message: string;
  status: "failed" | "rolled_back";
} {
  if (error instanceof SshJobError) {
    return { code: error.code, message: error.message, status: error.status };
  }
  const code =
    typeof error === "object" &&
    error !== null &&
    typeof (error as { code?: unknown }).code === "string"
      ? (error as { code: string }).code
      : "internal";
  return { code, message: "The SSH operation failed", status: "failed" };
}

/**
 * Creates the job, takes the lease (when requested), runs `work`, and records
 * the terminal status. A lease conflict throws before any job row is written
 * so callers can show "operation in progress" without a failed job.
 */
export async function runSshJob<T>(
  dependencies: RunSshJobDependencies,
  input: RunSshJobInput,
  work: (context: SshJobContext) => Promise<T>,
): Promise<SshJobOutcome<T>> {
  const now = dependencies.now ?? (() => new Date());
  const jobId = (dependencies.newId ?? randomUUID)();
  const execute = async (signal: AbortSignal): Promise<SshJobOutcome<T>> => {
    await dependencies.jobs.create({
      id: jobId,
      serverId: input.serverId,
      kind: input.kind,
      createdByUserId: input.userId,
    });
    await dependencies.jobs.transition(jobId, "running", {
      stage: "starting",
      startedAt: now(),
    });
    const context: SshJobContext = {
      jobId,
      signal,
      progress: async (stage, payload) => {
        await dependencies.jobs.progress(jobId, { stage, payload });
      },
    };
    try {
      const result = await work(context);
      await dependencies.jobs.transition(jobId, "succeeded", {
        stage: "done",
        completedAt: now(),
      });
      return { jobId, status: "succeeded", result };
    } catch (error) {
      const failure = jobErrorOf(error);
      await dependencies.jobs.transition(jobId, failure.status, {
        errorCode: failure.code,
        errorMessage: failure.message,
        completedAt: now(),
      });
      return {
        jobId,
        status: failure.status,
        errorCode: failure.code,
        errorMessage: failure.message,
      };
    }
  };

  if (!input.lockOperationType) {
    return execute(new AbortController().signal);
  }
  return withServerOperationLease(
    dependencies.leases,
    {
      serverId: input.serverId,
      operationType: input.lockOperationType,
      userId: input.userId,
    },
    (_lease, signal) => execute(signal),
    { now },
  );
}
