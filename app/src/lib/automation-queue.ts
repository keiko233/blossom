import { and, inArray, lt } from "drizzle-orm";
import PgBoss from "pg-boss";

import { db } from "@/db";
import { automationJob, automationJobEvent } from "@/db/automation-schema";
import { hostGroup, hostGroupMember } from "@/db/host-group-schema";
import { server } from "@/db/proxy-schema";
import { serverSshProfile } from "@/db/ssh-schema";
import { getServerEnv } from "@/lib/env";

export const AUTOMATION_RUN_QUEUE = "automation.run";
export const AUTOMATION_EVENTS_CHANNEL = "automation_job_events";

export interface AutomationRunJobPayload {
  jobId: string;
  playbookSlug: string;
  playbookFile: string | null;
  checkMode: boolean;
}

export interface ResolvedTargetHost {
  serverId: string;
  name: string;
  address: string;
  sshHost: string;
  sshPort: number;
  sshUsername: string;
  enabled: boolean;
  proxyEnabled: boolean;
  groupSlugs: string[];
  pinnedHostKeys: Array<{ algorithm: string; publicKey: string }>;
}

/**
 * Resolves a set of `targetGroupIds` (recursively including descendant groups)
 * and explicit `targetServerIds` into deduplicated SSH-capable hosts.
 */
export async function resolveAutomationTargetHosts(
  targetGroupIds: string[],
  targetServerIds: string[],
): Promise<ResolvedTargetHost[]> {
  const expandedGroupIds = new Set<string>(targetGroupIds);

  if (targetGroupIds.length > 0) {
    const allGroups = await db
      .select({
        id: hostGroup.id,
        parentId: hostGroup.parentId,
        slug: hostGroup.slug,
      })
      .from(hostGroup);
    const childrenByParent = new Map<string, string[]>();
    for (const g of allGroups) {
      if (g.parentId) {
        const list = childrenByParent.get(g.parentId) ?? [];
        list.push(g.id);
        childrenByParent.set(g.parentId, list);
      }
    }
    const queue = [...targetGroupIds];
    while (queue.length > 0) {
      const current = queue.shift()!;
      for (const childId of childrenByParent.get(current) ?? []) {
        if (!expandedGroupIds.has(childId)) {
          expandedGroupIds.add(childId);
          queue.push(childId);
        }
      }
    }
  }

  const resolvedServerIds = new Set<string>(targetServerIds);
  if (expandedGroupIds.size > 0) {
    const members = await db
      .select({ serverId: hostGroupMember.serverId })
      .from(hostGroupMember)
      .where(inArray(hostGroupMember.groupId, Array.from(expandedGroupIds)));
    for (const m of members) {
      resolvedServerIds.add(m.serverId);
    }
  }

  if (resolvedServerIds.size === 0) {
    return [];
  }

  const serverIdList = Array.from(resolvedServerIds);
  const [servers, profiles, memberships, groups] = await Promise.all([
    db.select().from(server).where(inArray(server.id, serverIdList)),
    db
      .select()
      .from(serverSshProfile)
      .where(inArray(serverSshProfile.serverId, serverIdList)),
    db
      .select()
      .from(hostGroupMember)
      .where(inArray(hostGroupMember.serverId, serverIdList)),
    db.select({ id: hostGroup.id, slug: hostGroup.slug }).from(hostGroup),
  ]);

  const profileByServer = new Map(profiles.map((p) => [p.serverId, p]));
  const slugByGroupId = new Map(groups.map((g) => [g.id, g.slug]));
  const slugsByServer = new Map<string, string[]>();
  for (const m of memberships) {
    const slug = slugByGroupId.get(m.groupId);
    if (slug) {
      const list = slugsByServer.get(m.serverId) ?? [];
      list.push(slug);
      slugsByServer.set(m.serverId, list);
    }
  }

  const hosts: ResolvedTargetHost[] = [];
  for (const s of servers) {
    const profile = profileByServer.get(s.id);
    if (!profile || !profile.sshEnabled) {
      continue;
    }
    const validPins = (profile.pinnedHostKeys ?? [])
      .filter(
        (k): k is typeof k & { publicKey: string } =>
          typeof k.publicKey === "string" && k.publicKey.trim().length > 0,
      )
      .map((k) => ({
        algorithm: k.algorithm,
        publicKey: k.publicKey.trim(),
      }));

    hosts.push({
      serverId: s.id,
      name: s.name,
      address: s.address,
      sshHost: profile.host,
      sshPort: profile.port,
      sshUsername: profile.username,
      enabled: s.enabled,
      proxyEnabled: s.proxyEnabled,
      groupSlugs: slugsByServer.get(s.id) ?? [],
      pinnedHostKeys: validPins,
    });
  }
  return hosts;
}

let sharedProducer: Promise<PgBoss> | undefined;

async function getAutomationProducer(): Promise<PgBoss> {
  if (sharedProducer) return sharedProducer;
  const env = getServerEnv();
  const boss = new PgBoss({
    connectionString: env.DATABASE_URL,
    schema: "pgboss",
    schedule: false,
    supervise: false,
  });
  boss.on("error", (err) => {
    console.error("[automation-queue] pg-boss producer error:", err.message);
  });
  sharedProducer = boss
    .start()
    .then(async () => {
      await boss.createQueue(AUTOMATION_RUN_QUEUE);
      return boss;
    })
    .catch((err) => {
      sharedProducer = undefined;
      throw err;
    });
  return sharedProducer;
}

/**
 * Enqueues an Ansible automation job into the shared PostgreSQL `pgboss` queue
 * consumed by the isolated `ansible-worker` container.
 */
export async function enqueueAutomationJob(
  payload: AutomationRunJobPayload,
): Promise<string | null> {
  const boss = await getAutomationProducer();
  return boss.send(AUTOMATION_RUN_QUEUE, payload, {
    retryLimit: 0,
    expireInSeconds: 3600,
    singletonKey: `automation-job-${payload.jobId}`,
  });
}

/**
 * Prunes automation job events and finished jobs older than retention window.
 */
export async function pruneAutomationJobHistory(options?: {
  now?: Date;
  retentionDays?: number;
}): Promise<{ deletedEvents: number; deletedJobs: number }> {
  const now = options?.now ?? new Date();
  const retentionDays =
    options?.retentionDays ?? getServerEnv().AUTOMATION_JOB_RETENTION_DAYS;
  const cutoff = new Date(now.getTime() - retentionDays * 86_400_000);

  const deletedEvents = await db
    .delete(automationJobEvent)
    .where(lt(automationJobEvent.createdAt, cutoff))
    .returning({ id: automationJobEvent.id });

  const deletedJobs = await db
    .delete(automationJob)
    .where(
      and(
        lt(automationJob.createdAt, cutoff),
        inArray(automationJob.status, ["succeeded", "failed", "cancelled"]),
      ),
    )
    .returning({ id: automationJob.id });

  return {
    deletedEvents: deletedEvents.length,
    deletedJobs: deletedJobs.length,
  };
}
