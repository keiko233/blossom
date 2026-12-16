import { createServerFn } from "@tanstack/react-start";
import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { z } from "zod";

import { db } from "@/db";
import {
  automationJob,
  automationJobEvent,
  automationJobHost,
  automationPlaybook,
  automationSchedule,
} from "@/db/automation-schema";
import { fromInput, fromResult } from "@/lib/admin-audit";
import { adminAudit } from "@/lib/admin-audit-middleware";
import {
  assertSafeCustomPlaybookYaml,
  assertSafeExtraVars,
  BUILTIN_PLAYBOOKS,
  getBuiltinPlaybook,
} from "@/lib/automation-builtin-playbooks";
import {
  AUTOMATION_EVENTS_CHANNEL,
  enqueueAutomationJob,
  resolveAutomationTargetHosts,
} from "@/lib/automation-queue";
import { ensureAdmin } from "@/lib/ensure-admin";
import { ensureSshStepUp } from "@/lib/ssh-step-up";

export const AUTOMATION_PLAYBOOKS_QUERY_KEY = [
  "admin",
  "automation-playbooks",
] as const;
export const AUTOMATION_JOBS_QUERY_KEY = ["admin", "automation-jobs"] as const;
export const AUTOMATION_SCHEDULES_QUERY_KEY = [
  "admin",
  "automation-schedules",
] as const;

const PLAYBOOK_SLUG_REGEX = /^[a-z0-9][a-z0-9-]{1,62}$/;
const CRON_FIELD_REGEX = /^(\*|[0-5]?\d)(\/\d+)?(-[0-5]?\d)?(,(\*|[0-5]?\d)(\/\d+)?(-[0-5]?\d)?)*$/;

function isValidFiveFieldCron(expr: string): boolean {
  const parts = expr.trim().split(/\s+/);
  if (parts.length !== 5) return false;
  return parts.every((p) => CRON_FIELD_REGEX.test(p));
}

const savePlaybookSchema = z
  .object({
    id: z.string().min(1).max(64).optional(),
    slug: z.string().trim().regex(PLAYBOOK_SLUG_REGEX),
    name: z.string().trim().min(1).max(120),
    description: z.string().trim().max(500).default(""),
    yamlContent: z.string().min(1).max(64 * 1024),
    varsSchemaJson: z.record(z.string(), z.json()).default({}),
    requiresStepUp: z.boolean().default(true),
  })
  .strict();

const idInputSchema = z.object({ id: z.string().min(1).max(64) }).strict();

const createJobSchema = z
  .object({
    playbookSlug: z.string().trim().regex(PLAYBOOK_SLUG_REGEX),
    targetGroupIds: z.array(z.string().min(1).max(64)).max(50).default([]),
    targetServerIds: z.array(z.string().min(1).max(64)).max(200).default([]),
    extraVarsJson: z.record(z.string(), z.json()).default({}),
    checkMode: z.boolean().default(false),
  })
  .strict()
  .refine(
    (v) => v.targetGroupIds.length > 0 || v.targetServerIds.length > 0,
    "At least one target host or host group is required",
  );

const createScheduleSchema = z
  .object({
    name: z.string().trim().min(1).max(120),
    playbookSlug: z.string().trim().regex(PLAYBOOK_SLUG_REGEX),
    cronExpression: z
      .string()
      .trim()
      .refine(isValidFiveFieldCron, "Must be a valid 5-field cron expression"),
    targetGroupIds: z.array(z.string().min(1).max(64)).max(50).default([]),
    targetServerIds: z.array(z.string().min(1).max(64)).max(200).default([]),
    extraVarsJson: z.record(z.string(), z.json()).default({}),
    enabled: z.boolean().default(true),
  })
  .strict()
  .refine(
    (v) => v.targetGroupIds.length > 0 || v.targetServerIds.length > 0,
    "At least one target host or host group is required",
  );

const toggleScheduleSchema = z
  .object({
    id: z.string().min(1).max(64),
    enabled: z.boolean(),
  })
  .strict();

export const listAutomationPlaybooks = createServerFn({
  method: "GET",
}).handler(async () => {
  await ensureAdmin();
  const custom = await db
    .select()
    .from(automationPlaybook)
    .orderBy(asc(automationPlaybook.name));
  return {
    builtin: [...BUILTIN_PLAYBOOKS],
    custom,
  };
});

export const saveAutomationPlaybook = createServerFn({ method: "POST" })
  .middleware([
    adminAudit("automation.playbook_save", {
      targetType: "automation_playbook",
      targetId: fromResult("id"),
    }),
  ])
  .validator(savePlaybookSchema)
  .handler(async ({ data }) => {
    await ensureAdmin();
    await ensureSshStepUp();
    if (getBuiltinPlaybook(data.slug)) {
      throw new Error(
        `Slug "${data.slug}" is reserved by a built-in Blossom playbook`,
      );
    }
    assertSafeCustomPlaybookYaml(data.yamlContent);

    if (data.id) {
      const [updated] = await db
        .update(automationPlaybook)
        .set({
          slug: data.slug,
          name: data.name,
          description: data.description,
          yamlContent: data.yamlContent,
          varsSchemaJson: data.varsSchemaJson,
          requiresStepUp: data.requiresStepUp,
        })
        .where(eq(automationPlaybook.id, data.id))
        .returning();
      if (!updated) throw new Error("Playbook not found");
      return updated;
    }

    const [created] = await db
      .insert(automationPlaybook)
      .values({
        id: randomUUID(),
        slug: data.slug,
        name: data.name,
        description: data.description,
        source: "custom",
        playbookFile: null,
        yamlContent: data.yamlContent,
        varsSchemaJson: data.varsSchemaJson,
        requiresStepUp: data.requiresStepUp,
      })
      .returning();
    return created!;
  });

export const deleteAutomationPlaybook = createServerFn({ method: "POST" })
  .middleware([
    adminAudit("automation.playbook_delete", {
      targetType: "automation_playbook",
      targetId: fromInput("id"),
    }),
  ])
  .validator(idInputSchema)
  .handler(async ({ data }) => {
    await ensureAdmin();
    const [deleted] = await db
      .delete(automationPlaybook)
      .where(eq(automationPlaybook.id, data.id))
      .returning({ id: automationPlaybook.id });
    if (!deleted) throw new Error("Playbook not found");
    return deleted;
  });

export const listAutomationJobs = createServerFn({ method: "GET" }).handler(
  async () => {
    await ensureAdmin();
    const jobs = await db
      .select()
      .from(automationJob)
      .orderBy(desc(automationJob.createdAt))
      .limit(100);
    if (jobs.length === 0) return [];

    const hosts = await db
      .select()
      .from(automationJobHost)
      .where(
        inArray(
          automationJobHost.jobId,
          jobs.map((j) => j.id),
        ),
      );
    const hostsByJob = new Map<string, typeof hosts>();
    for (const h of hosts) {
      const list = hostsByJob.get(h.jobId) ?? [];
      list.push(h);
      hostsByJob.set(h.jobId, list);
    }

    return jobs.map((job) => ({
      ...job,
      hosts: hostsByJob.get(job.id) ?? [],
    }));
  },
);

export const getAutomationJobDetail = createServerFn({ method: "GET" })
  .validator(idInputSchema)
  .handler(async ({ data }) => {
    await ensureAdmin();
    const [job] = await db
      .select()
      .from(automationJob)
      .where(eq(automationJob.id, data.id))
      .limit(1);
    if (!job) throw new Error("Automation job not found");

    const [hosts, events] = await Promise.all([
      db
        .select()
        .from(automationJobHost)
        .where(eq(automationJobHost.jobId, job.id))
        .orderBy(asc(automationJobHost.hostLabel)),
      db
        .select()
        .from(automationJobEvent)
        .where(eq(automationJobEvent.jobId, job.id))
        .orderBy(asc(automationJobEvent.seq))
        .limit(500),
    ]);

    return { job, hosts, events };
  });

async function resolvePlaybookRef(slug: string): Promise<{
  playbookId: string | null;
  playbookFile: string | null;
}> {
  const builtin = getBuiltinPlaybook(slug);
  if (builtin) {
    return { playbookId: null, playbookFile: builtin.playbookFile };
  }
  const [custom] = await db
    .select({ id: automationPlaybook.id })
    .from(automationPlaybook)
    .where(eq(automationPlaybook.slug, slug))
    .limit(1);
  if (!custom) {
    throw new Error(`Playbook "${slug}" not found`);
  }
  return { playbookId: custom.id, playbookFile: null };
}

async function dispatchQueuedJob(
  jobId: string,
  playbookSlug: string,
  playbookFile: string | null,
  checkMode: boolean,
): Promise<string | null> {
  try {
    const pgBossJobId = await enqueueAutomationJob({
      jobId,
      playbookSlug,
      playbookFile,
      checkMode,
    });
    if (pgBossJobId) {
      await db
        .update(automationJob)
        .set({ pgBossJobId })
        .where(eq(automationJob.id, jobId));
    }
    return pgBossJobId;
  } catch (error) {
    await db
      .update(automationJob)
      .set({
        status: "failed",
        finishedAt: new Date(),
        summaryMessage: `Failed to enqueue job: ${
          error instanceof Error ? error.message : "unknown error"
        }`,
      })
      .where(eq(automationJob.id, jobId));
    throw error;
  }
}

export const createAutomationJob = createServerFn({ method: "POST" })
  .middleware([
    adminAudit("automation.job_create", {
      targetType: "automation_job",
      targetId: fromResult("id"),
    }),
  ])
  .validator(createJobSchema)
  .handler(async ({ data }) => {
    await ensureAdmin();
    const session = await ensureSshStepUp();
    assertSafeExtraVars(data.extraVarsJson);

    const { playbookId, playbookFile } = await resolvePlaybookRef(
      data.playbookSlug,
    );
    const targets = await resolveAutomationTargetHosts(
      data.targetGroupIds,
      data.targetServerIds,
    );
    if (targets.length === 0) {
      throw new Error(
        "No SSH-enabled target hosts matched the selected groups/hosts",
      );
    }

    const jobId = randomUUID();
    const [created] = await db.transaction(async (tx) => {
      const [row] = await tx
        .insert(automationJob)
        .values({
          id: jobId,
          playbookId,
          playbookSlug: data.playbookSlug,
          status: "queued",
          targetGroupIds: data.targetGroupIds,
          targetServerIds: targets.map((t) => t.serverId),
          extraVarsJson: data.extraVarsJson,
          checkMode: data.checkMode,
          triggeredByUserId: session.user.id,
        })
        .returning();

      await tx.insert(automationJobHost).values(
        targets.map((t) => ({
          id: randomUUID(),
          jobId,
          serverId: t.serverId,
          hostLabel: `${t.name} (${t.sshHost}:${t.sshPort})`,
          status: "pending" as const,
        })),
      );
      return [row!];
    });

    const pgBossJobId = await dispatchQueuedJob(
      jobId,
      data.playbookSlug,
      playbookFile,
      data.checkMode,
    );

    return { ...created!, pgBossJobId, targetCount: targets.length };
  });

/**
 * Re-runs a previous automation job restricted strictly to hosts that ended
 * in `failed` or `unreachable` state.
 */
export const retryFailedAutomationHosts = createServerFn({ method: "POST" })
  .middleware([
    adminAudit("automation.job_retry", {
      targetType: "automation_job",
      targetId: fromResult("id"),
    }),
  ])
  .validator(idInputSchema)
  .handler(async ({ data }) => {
    await ensureAdmin();
    const session = await ensureSshStepUp();
    const [original] = await db
      .select()
      .from(automationJob)
      .where(eq(automationJob.id, data.id))
      .limit(1);
    if (!original) throw new Error("Original automation job not found");

    const failedHosts = await db
      .select()
      .from(automationJobHost)
      .where(eq(automationJobHost.jobId, original.id));
    const retryServerIds = failedHosts
      .filter((h) => h.status === "failed" || h.status === "unreachable")
      .map((h) => h.serverId);

    if (retryServerIds.length === 0) {
      throw new Error("No failed or unreachable hosts to retry");
    }

    const { playbookId, playbookFile } = await resolvePlaybookRef(
      original.playbookSlug,
    );
    const targets = await resolveAutomationTargetHosts([], retryServerIds);
    if (targets.length === 0) {
      throw new Error("Failed hosts are no longer SSH-enabled");
    }

    const newJobId = randomUUID();
    const [created] = await db.transaction(async (tx) => {
      const [row] = await tx
        .insert(automationJob)
        .values({
          id: newJobId,
          playbookId,
          playbookSlug: original.playbookSlug,
          status: "queued",
          targetGroupIds: [],
          targetServerIds: targets.map((t) => t.serverId),
          extraVarsJson: original.extraVarsJson,
          checkMode: original.checkMode,
          triggeredByUserId: session.user.id,
        })
        .returning();

      await tx.insert(automationJobHost).values(
        targets.map((t) => ({
          id: randomUUID(),
          jobId: newJobId,
          serverId: t.serverId,
          hostLabel: `${t.name} (${t.sshHost}:${t.sshPort})`,
          status: "pending" as const,
        })),
      );
      return [row!];
    });

    const pgBossJobId = await dispatchQueuedJob(
      newJobId,
      original.playbookSlug,
      playbookFile,
      original.checkMode,
    );

    return { ...created!, pgBossJobId, targetCount: targets.length };
  });

export const cancelAutomationJob = createServerFn({ method: "POST" })
  .middleware([
    adminAudit("automation.job_cancel", {
      targetType: "automation_job",
      targetId: fromInput("id"),
    }),
  ])
  .validator(idInputSchema)
  .handler(async ({ data }) => {
    await ensureAdmin();
    const [updated] = await db
      .update(automationJob)
      .set({
        status: "cancelled",
        finishedAt: new Date(),
        summaryMessage: "Cancelled by administrator",
      })
      .where(
        and(
          eq(automationJob.id, data.id),
          inArray(automationJob.status, ["queued", "running"]),
        ),
      )
      .returning();
    if (!updated) {
      throw new Error("Automation job is not active or does not exist");
    }

    // Wake active SSE listeners immediately.
    const notifyPayload = JSON.stringify({
      jobId: updated.id,
      kind: "done",
      status: "cancelled",
    });
    await db.execute(
      sql`SELECT pg_notify(${AUTOMATION_EVENTS_CHANNEL}, ${notifyPayload})`,
    );

    return updated;
  });

export const listAutomationSchedules = createServerFn({
  method: "GET",
}).handler(async () => {
  await ensureAdmin();
  return db
    .select()
    .from(automationSchedule)
    .orderBy(desc(automationSchedule.createdAt));
});

export const createAutomationSchedule = createServerFn({ method: "POST" })
  .middleware([
    adminAudit("automation.schedule_create", {
      targetType: "automation_schedule",
      targetId: fromResult("id"),
    }),
  ])
  .validator(createScheduleSchema)
  .handler(async ({ data }) => {
    const session = await ensureAdmin();
    await ensureSshStepUp();
    assertSafeExtraVars(data.extraVarsJson);
    if (data.playbookSlug === "reinstall-os" || data.playbookSlug === "rebuild-proxy-host") {
      throw new Error("Destructive OS reinstall/rebuild playbooks cannot be scheduled on a recurring cron");
    }
    await resolvePlaybookRef(data.playbookSlug);

    const [created] = await db
      .insert(automationSchedule)
      .values({
        id: randomUUID(),
        name: data.name,
        playbookSlug: data.playbookSlug,
        cronExpression: data.cronExpression,
        targetGroupIds: data.targetGroupIds,
        targetServerIds: data.targetServerIds,
        extraVarsJson: data.extraVarsJson,
        enabled: data.enabled,
        createdByUserId: session.user.id,
      })
      .returning();
    return created!;
  });

export const toggleAutomationSchedule = createServerFn({ method: "POST" })
  .middleware([
    adminAudit("automation.schedule_toggle", {
      targetType: "automation_schedule",
      targetId: fromInput("id"),
    }),
  ])
  .validator(toggleScheduleSchema)
  .handler(async ({ data }) => {
    await ensureAdmin();
    await ensureSshStepUp();
    const [updated] = await db
      .update(automationSchedule)
      .set({ enabled: data.enabled })
      .where(eq(automationSchedule.id, data.id))
      .returning();
    if (!updated) throw new Error("Schedule not found");
    return updated;
  });

export const deleteAutomationSchedule = createServerFn({ method: "POST" })
  .middleware([
    adminAudit("automation.schedule_delete", {
      targetType: "automation_schedule",
      targetId: fromInput("id"),
    }),
  ])
  .validator(idInputSchema)
  .handler(async ({ data }) => {
    await ensureAdmin();
    const [deleted] = await db
      .delete(automationSchedule)
      .where(eq(automationSchedule.id, data.id))
      .returning({ id: automationSchedule.id });
    if (!deleted) throw new Error("Schedule not found");
    return deleted;
  });

const triggerHostRebuildSchema = z
  .object({
    serverId: z.string().min(1).max(64),
    targetDistro: z
      .enum(["debian-12", "ubuntu-24.04", "alpine-3.20"])
      .default("debian-12"),
    confirmDestructiveReinstall: z.literal(true),
  })
  .strict();

/**
 * Triggers the end-to-end `rebuild-proxy-host` Ansible pipeline for a single
 * host (reinstall OS -> baseline hardening -> deploy & enroll `server-agent`).
 */
export const triggerHostProxyRebuild = createServerFn({ method: "POST" })
  .middleware([
    adminAudit("automation.host_rebuild", {
      targetType: "automation_job",
      targetId: fromResult("id"),
    }),
  ])
  .validator(triggerHostRebuildSchema)
  .handler(async ({ data }) => {
    await ensureAdmin();
    const session = await ensureSshStepUp();
    const targets = await resolveAutomationTargetHosts([], [data.serverId]);
    const target = targets[0];
    if (!target) {
      throw new Error(
        "Target host does not have an enabled SSH profile for automated rebuild",
      );
    }
    if (!target.enabled) {
      throw new Error("Cannot rebuild a disabled server");
    }
    if (!target.proxyEnabled) {
      throw new Error(
        "Host does not have proxy workload enabled (enable proxyEnabled first)",
      );
    }

    const extraVars = {
      target_distro: data.targetDistro,
      confirm_destructive_reinstall: true,
    };
    assertSafeExtraVars(extraVars);

    const jobId = randomUUID();
    const [created] = await db.transaction(async (tx) => {
      const [row] = await tx
        .insert(automationJob)
        .values({
          id: jobId,
          playbookId: null,
          playbookSlug: "rebuild-proxy-host",
          status: "queued",
          targetGroupIds: [],
          targetServerIds: [data.serverId],
          extraVarsJson: extraVars,
          checkMode: false,
          triggeredByUserId: session.user.id,
        })
        .returning();

      await tx.insert(automationJobHost).values(
        targets.map((t) => ({
          id: randomUUID(),
          jobId,
          serverId: t.serverId,
          hostLabel: `${t.name} (${t.sshHost}:${t.sshPort})`,
          status: "pending" as const,
        })),
      );
      return [row!];
    });

    const pgBossJobId = await dispatchQueuedJob(
      jobId,
      "rebuild-proxy-host",
      "rebuild-proxy-host.yml",
      false,
    );

    return { ...created!, pgBossJobId, targetCount: targets.length };
  });
