import { z } from "zod";

import { SSH_JOB_STATUSES } from "./ssh";

/**
 * Browser-safe shapes for SSH host operations (spec §5): SSH-host telemetry,
 * journald log records, SFTP entries and job status. Nothing here carries
 * credentials, terminal bytes, file contents beyond the bounded text editor,
 * or raw remote command output.
 */

// --- Telemetry ---

const byteCount = z.number().int().nonnegative();
const usage = z
  .object({ used: byteCount, total: byteCount })
  .refine(({ used, total }) => used <= total);

/**
 * One live SSH-host sample. `networkScope: "ssh-host"` and an `ssh-host:`
 * `scopeKey` keep it apart from agent samples (`"agent"`), so the two series
 * are never mixed. SSH samples are live-only: they are never written to the
 * 60-second metric history.
 */
export const sshHostTelemetrySampleSchema = z.object({
  networkScope: z.literal("ssh-host"),
  scopeKey: z.string().min(1).max(256).startsWith("ssh-host:"),
  sampledAt: z.iso.datetime(),
  cpuPercent: z.number().min(0).max(100).nullable(),
  memory: usage.nullable(),
  disk: usage.nullable(),
  network: z
    .object({
      txBytesPerSecond: z.number().finite().nonnegative(),
      rxBytesPerSecond: z.number().finite().nonnegative(),
      windowMs: z.number().int().min(1).max(300_000),
    })
    .nullable(),
});
export type SshHostTelemetrySample = z.infer<
  typeof sshHostTelemetrySampleSchema
>;

// --- Logs ---

export const SSH_JOURNAL_LEVELS = [
  "trace",
  "debug",
  "info",
  "warn",
  "error",
] as const;
export type SshJournalLevel = (typeof SSH_JOURNAL_LEVELS)[number];

export const sshJournalRecordSchema = z.object({
  /** journald `__CURSOR`, used to resume after the last record. */
  cursor: z.string().min(1).max(512),
  time: z.iso.datetime(),
  level: z.enum(SSH_JOURNAL_LEVELS),
  unit: z.string().max(256).nullable(),
  identifier: z.string().max(256).nullable(),
  pid: z.number().int().positive().nullable(),
  text: z.string().max(8192),
  truncated: z.boolean(),
});
export type SshJournalRecord = z.infer<typeof sshJournalRecordSchema>;

/** Units the log viewer may query; anything else needs an explicit allow. */
export const sshJournalQuerySchema = z
  .object({
    units: z
      .array(
        z
          .string()
          .regex(/^[A-Za-z0-9@._:-]{1,128}\.(service|socket|timer|scope)$/),
      )
      .max(8)
      .default([]),
    since: z.iso.datetime().optional(),
    afterCursor: z.string().min(1).max(512).optional(),
    priorityAtMost: z.number().int().min(0).max(7).optional(),
    limit: z.number().int().min(1).max(1000).default(200),
    grep: z.string().min(1).max(256).optional(),
  })
  .strict();
export type SshJournalQuery = z.infer<typeof sshJournalQuerySchema>;

// --- SFTP ---

export const SSH_SFTP_ENTRY_TYPES = [
  "file",
  "directory",
  "symlink",
  "other",
] as const;

export const sshSftpEntrySchema = z.object({
  name: z.string().min(1).max(4096),
  path: z.string().min(1).max(4096),
  type: z.enum(SSH_SFTP_ENTRY_TYPES),
  size: byteCount.nullable(),
  mode: z.number().int().nonnegative().nullable(),
  modifiedAt: z.iso.datetime().nullable(),
  /** `~/.ssh/authorized_keys` and similar: edits can lock Blossom out. */
  sensitive: z.boolean(),
});
export type SshSftpEntry = z.infer<typeof sshSftpEntrySchema>;

/** Text editor bound: larger files are download-only. */
export const SSH_SFTP_TEXT_MAX_BYTES = 1024 * 1024;

// --- Jobs ---

export const AGENT_INSTALL_STEP_KEYS = [
  "downloading_agent",
  "github_proxy_fallback",
  "ghcr_proxy_fallback",
  "preparing_runtime",
  "downloading_sing_box",
  "enrolling_grant",
  "starting_agent",
] as const;
export type AgentInstallStepKey = (typeof AGENT_INSTALL_STEP_KEYS)[number];

export const AGENT_INSTALL_STEP_STATUSES = [
  "running",
  "done",
  "warning",
  "error",
] as const;
export type AgentInstallStepStatus =
  (typeof AGENT_INSTALL_STEP_STATUSES)[number];

export const agentInstallStepEntrySchema = z
  .object({
    key: z.enum(AGENT_INSTALL_STEP_KEYS),
    status: z.enum(AGENT_INSTALL_STEP_STATUSES),
    at: z.string().min(1).max(64),
  })
  .strict();
export type AgentInstallStepEntry = z.infer<typeof agentInstallStepEntrySchema>;

/**
 * Secret-free metadata recorded for `agent_install` jobs. Never carries raw
 * remote output, enrollment grants, or credentials.
 */
export const agentInstallProgressSchema = z
  .object({
    runtimeMode: z.enum(["docker", "systemd"]).optional(),
    architecture: z.enum(["amd64", "arm64"]).optional(),
    os: z.string().max(128).nullable().optional(),
    replace: z.boolean().optional(),
    steps: z.array(agentInstallStepEntrySchema).max(32).optional(),
  })
  .strict();
export type AgentInstallProgress = z.infer<typeof agentInstallProgressSchema>;

export const sshJobDtoSchema = z
  .object({
    id: z.string().min(1).max(128),
    serverId: z.string().min(1).max(128),
    kind: z.string().min(1).max(64),
    status: z.enum(SSH_JOB_STATUSES),
    stage: z.string().max(64).nullable(),
    progressPayload: agentInstallProgressSchema.nullable().optional(),
    errorCode: z.string().max(64).nullable(),
    errorMessage: z.string().max(512).nullable(),
    startedAt: z.date().nullable(),
    completedAt: z.date().nullable(),
    createdAt: z.date(),
  })
  .strict();
export type SshJobDTO = z.infer<typeof sshJobDtoSchema>;
