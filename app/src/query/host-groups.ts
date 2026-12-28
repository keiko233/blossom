import { getWorkloadEngineDescriptor } from "@blossom/domain/host-workloads";
import { createServerFn } from "@tanstack/react-start";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { z } from "zod";

import { db, type Database } from "@/db";
import { hostGroup, hostGroupMember } from "@/db/host-group-schema";
import { server } from "@/db/proxy-schema";
import { hostWorkload } from "@/db/workload-schema";
import { fromInput, fromResult } from "@/lib/admin-audit";
import { adminAudit } from "@/lib/admin-audit-middleware";
import { notifyAgentConfigChanged } from "@/lib/agent-notifications";
import { ensureAdmin } from "@/lib/ensure-admin";
import {
  HOST_GROUP_SLUG_REGEX,
  RESERVED_HOST_GROUP_SLUGS,
} from "@/lib/host-csv-import";
import { isUniqueViolation } from "@/lib/pg-error";
import type { JsonValue } from "@/orpc/proxy/schema";
import { recordConfigChange } from "@/query/config-change";

export const HOST_GROUPS_QUERY_KEY = ["admin", "host-groups"] as const;

// oxlint-disable-next-line no-control-regex
const NO_CONTROL_CHARS = /^[^\x00-\x1f\x7f]*$/;
const ANSIBLE_VAR_KEY_REGEX = /^[a-zA-Z_][a-zA-Z0-9_]{0,63}$/;
const SAFE_COLOR_REGEX = /^(#[0-9a-fA-F]{3,8}|[a-z][a-z0-9-]{0,24})$/;
const MAX_GROUP_HIERARCHY_DEPTH = 16;
const MAX_VARIABLES_JSON_BYTES = 16 * 1024;
const MAX_VARIABLES_DEPTH = 6;
const MAX_VARIABLES_NODES = 200;
const HOST_GROUP_LOCK_KEY = 0x626c6f73; // stable advisory xact lock key for hierarchy edits

const FORBIDDEN_VAR_KEY_PATTERN =
  /(password|passwd|secret|private_?key|token|passphrase|ssh_pass|become_pass|winrm_pass|api_?key|access_?key|credential|bearer|jwt|vault)/i;
const PEM_PRIVATE_KEY_PATTERN = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/;

const hostGroupSlugSchema = z
  .string()
  .trim()
  .min(1)
  .max(63)
  .regex(
    HOST_GROUP_SLUG_REGEX,
    "Group slug must be lowercase alphanumeric/underscore for Ansible inventory compatibility",
  )
  .refine(
    (slug) => !RESERVED_HOST_GROUP_SLUGS.has(slug),
    "Group slug cannot use Ansible reserved names (all, ungrouped, localhost)",
  );

const createHostGroupSchema = z
  .object({
    slug: hostGroupSlugSchema,
    name: z.string().trim().min(1).max(120).regex(NO_CONTROL_CHARS),
    description: z
      .string()
      .trim()
      .max(500)
      .regex(NO_CONTROL_CHARS)
      .nullable()
      .optional(),
    parentId: z.string().min(1).max(64).nullable().optional(),
    color: z.string().trim().regex(SAFE_COLOR_REGEX).nullable().optional(),
    variablesJson: z.record(z.string(), z.json()).default({}),
  })
  .strict();

const updateHostGroupSchema = z
  .object({
    id: z.string().min(1).max(64),
    slug: hostGroupSlugSchema.optional(),
    name: z.string().trim().min(1).max(120).regex(NO_CONTROL_CHARS).optional(),
    description: z
      .string()
      .trim()
      .max(500)
      .regex(NO_CONTROL_CHARS)
      .nullable()
      .optional(),
    parentId: z.string().min(1).max(64).nullable().optional(),
    color: z.string().trim().regex(SAFE_COLOR_REGEX).nullable().optional(),
    variablesJson: z.record(z.string(), z.json()).optional(),
  })
  .strict();

const hostGroupIdSchema = z
  .object({
    id: z.string().min(1).max(64),
  })
  .strict();

const setHostGroupMembersSchema = z
  .object({
    groupId: z.string().min(1).max(64),
    serverIds: z.array(z.string().min(1).max(64)).max(500),
  })
  .strict();

const updateHostMetadataSchema = z
  .object({
    serverId: z.string().min(1).max(64),
    proxyEnabled: z.boolean().optional(),
    tags: z
      .array(z.string().trim().min(1).max(48).regex(NO_CONTROL_CHARS))
      .max(32)
      .optional(),
    remark: z
      .string()
      .trim()
      .max(500)
      .regex(NO_CONTROL_CHARS)
      .nullable()
      .optional(),
  })
  .strict();

/**
 * Recursively ensures `variablesJson` contains only safe, bounded, non-secret
 * Ansible group variables (no passwords, tokens, private keys, or PEM blocks).
 */
function assertSafeGroupVariables(vars: Record<string, JsonValue>): void {
  const serialized = JSON.stringify(vars);
  if (serialized.length > MAX_VARIABLES_JSON_BYTES) {
    throw new Error(
      `variablesJson exceeds maximum size of ${MAX_VARIABLES_JSON_BYTES} bytes`,
    );
  }

  for (const topKey of Object.keys(vars)) {
    if (!ANSIBLE_VAR_KEY_REGEX.test(topKey)) {
      throw new Error(
        `Invalid Ansible variable name "${topKey}" (must match [a-zA-Z_][a-zA-Z0-9_]*)`,
      );
    }
  }

  let visitedNodes = 0;
  function walk(value: unknown, depth: number): void {
    if (depth > MAX_VARIABLES_DEPTH) {
      throw new Error(
        `variablesJson exceeds maximum nesting depth of ${MAX_VARIABLES_DEPTH}`,
      );
    }
    visitedNodes++;
    if (visitedNodes > MAX_VARIABLES_NODES) {
      throw new Error(
        `variablesJson exceeds maximum complexity of ${MAX_VARIABLES_NODES} nodes`,
      );
    }
    if (typeof value === "string") {
      if (PEM_PRIVATE_KEY_PATTERN.test(value)) {
        throw new Error(
          "Private key material must not be stored in host group variablesJson",
        );
      }
      return;
    }
    if (Array.isArray(value)) {
      for (const item of value) {
        walk(item, depth + 1);
      }
      return;
    }
    if (value && typeof value === "object") {
      for (const [key, nested] of Object.entries(value)) {
        if (FORBIDDEN_VAR_KEY_PATTERN.test(key)) {
          throw new Error(
            `Secret-like variable "${key}" must not be stored in host group variablesJson; use Blossom SSH CA or credential vault instead`,
          );
        }
        walk(nested, depth + 1);
      }
    }
  }

  walk(vars, 0);
}

type DbExecutor = Pick<Database, "select">;

async function assertNoGroupCycle(
  executor: DbExecutor,
  groupId: string | null,
  parentId: string | null | undefined,
): Promise<void> {
  if (!parentId) return;
  if (groupId && parentId === groupId) {
    throw new Error("A host group cannot be its own parent");
  }
  const all = await executor
    .select({ id: hostGroup.id, parentId: hostGroup.parentId })
    .from(hostGroup);
  const byId = new Map(all.map((row) => [row.id, row.parentId]));
  if (!byId.has(parentId)) {
    throw new Error("Parent host group not found");
  }
  let cursor: string | null | undefined = parentId;
  const visited = new Set<string>(groupId ? [groupId] : []);
  let depth = 0;
  while (cursor) {
    if (visited.has(cursor)) {
      throw new Error("Host group hierarchy cannot contain a cycle");
    }
    visited.add(cursor);
    depth++;
    if (depth > MAX_GROUP_HIERARCHY_DEPTH) {
      throw new Error(
        `Host group hierarchy exceeds maximum depth of ${MAX_GROUP_HIERARCHY_DEPTH}`,
      );
    }
    cursor = byId.get(cursor) ?? null;
  }
}

export interface HostGroupDTO {
  id: string;
  slug: string;
  name: string;
  description: string | null;
  parentId: string | null;
  color: string | null;
  variablesJson: Record<string, JsonValue>;
  serverIds: string[];
  createdAt: Date;
  updatedAt: Date;
}

export const listHostGroups = createServerFn({ method: "GET" }).handler(
  async (): Promise<HostGroupDTO[]> => {
    await ensureAdmin();
    const [groups, members] = await Promise.all([
      db.select().from(hostGroup).orderBy(asc(hostGroup.name)),
      db.select().from(hostGroupMember),
    ]);
    const membersByGroup = new Map<string, string[]>();
    for (const m of members) {
      const list = membersByGroup.get(m.groupId) ?? [];
      list.push(m.serverId);
      membersByGroup.set(m.groupId, list);
    }
    return groups.map((g) => ({
      ...g,
      serverIds: membersByGroup.get(g.id) ?? [],
    }));
  },
);

export const createHostGroup = createServerFn({ method: "POST" })
  .middleware([
    adminAudit("hostgroup.create", {
      targetType: "host_group",
      targetId: fromResult("id"),
    }),
  ])
  .validator(createHostGroupSchema)
  .handler(async ({ data }) => {
    await ensureAdmin();
    assertSafeGroupVariables(data.variablesJson);

    try {
      const created = await db.transaction(async (tx) => {
        await tx.execute(
          sql`SELECT pg_advisory_xact_lock(${HOST_GROUP_LOCK_KEY})`,
        );
        await assertNoGroupCycle(tx, null, data.parentId);
        const [row] = await tx
          .insert(hostGroup)
          .values({
            id: randomUUID(),
            slug: data.slug,
            name: data.name,
            description: data.description ?? null,
            parentId: data.parentId ?? null,
            color: data.color ?? null,
            variablesJson: data.variablesJson,
          })
          .returning();
        return row!;
      });
      return { ...created, serverIds: [] as string[] };
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new Error(`Host group slug "${data.slug}" already exists`);
      }
      throw error;
    }
  });

export const updateHostGroup = createServerFn({ method: "POST" })
  .middleware([
    adminAudit("hostgroup.update", {
      targetType: "host_group",
      targetId: fromInput("id"),
    }),
  ])
  .validator(updateHostGroupSchema)
  .handler(async ({ data }) => {
    await ensureAdmin();
    const { id, ...patch } = data;
    if (patch.variablesJson !== undefined) {
      assertSafeGroupVariables(patch.variablesJson);
    }

    try {
      const updated = await db.transaction(async (tx) => {
        await tx.execute(
          sql`SELECT pg_advisory_xact_lock(${HOST_GROUP_LOCK_KEY})`,
        );
        if (patch.parentId !== undefined) {
          await assertNoGroupCycle(tx, id, patch.parentId);
        }
        const [row] = await tx
          .update(hostGroup)
          .set(patch)
          .where(eq(hostGroup.id, id))
          .returning();
        if (!row) {
          throw new Error("Host group not found");
        }
        return row;
      });
      return updated;
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new Error(`Host group slug "${patch.slug}" already exists`);
      }
      throw error;
    }
  });

export const deleteHostGroup = createServerFn({ method: "POST" })
  .middleware([
    adminAudit("hostgroup.delete", {
      targetType: "host_group",
      targetId: fromInput("id"),
    }),
  ])
  .validator(hostGroupIdSchema)
  .handler(async ({ data }) => {
    await ensureAdmin();
    const [deleted] = await db
      .delete(hostGroup)
      .where(eq(hostGroup.id, data.id))
      .returning({ id: hostGroup.id });
    if (!deleted) {
      throw new Error("Host group not found");
    }
    return deleted;
  });

export const setHostGroupMembers = createServerFn({ method: "POST" })
  .middleware([
    adminAudit("hostgroup.members_set", {
      targetType: "host_group",
      targetId: fromInput("groupId"),
    }),
  ])
  .validator(setHostGroupMembersSchema)
  .handler(async ({ data }) => {
    await ensureAdmin();
    const uniqueServerIds = Array.from(new Set(data.serverIds));

    await db.transaction(async (tx) => {
      const [group] = await tx
        .select({ id: hostGroup.id })
        .from(hostGroup)
        .where(eq(hostGroup.id, data.groupId))
        .limit(1);
      if (!group) {
        throw new Error("Host group not found");
      }

      if (uniqueServerIds.length > 0) {
        const existingServers = await tx
          .select({ id: server.id })
          .from(server)
          .where(inArray(server.id, uniqueServerIds));
        if (existingServers.length !== uniqueServerIds.length) {
          throw new Error("One or more specified servers do not exist");
        }
      }

      await tx
        .delete(hostGroupMember)
        .where(eq(hostGroupMember.groupId, data.groupId));

      if (uniqueServerIds.length > 0) {
        await tx.insert(hostGroupMember).values(
          uniqueServerIds.map((serverId) => ({
            groupId: data.groupId,
            serverId,
          })),
        );
      }
    });

    return { groupId: data.groupId, serverIds: uniqueServerIds };
  });

/**
 * Updates Host-First metadata (`proxyEnabled`, `tags`, `remark`) on a server
 * without requiring proxy-node configuration changes.
 */
export const updateHostMetadata = createServerFn({ method: "POST" })
  .middleware([
    adminAudit("server.metadata_update", {
      targetType: "server",
      targetId: fromInput("serverId"),
    }),
  ])
  .validator(updateHostMetadataSchema)
  .handler(async ({ data }) => {
    await ensureAdmin();
    const { serverId, ...patch } = data;
    let changedServerIds: string[] = [];

    const updated = await db.transaction(async (tx) => {
      const [existing] = await tx
        .select()
        .from(server)
        .where(eq(server.id, serverId))
        .limit(1);
      if (!existing) {
        throw new Error("Server not found");
      }

      const [row] = await tx
        .update(server)
        .set(patch)
        .where(eq(server.id, serverId))
        .returning({
          id: server.id,
          proxyEnabled: server.proxyEnabled,
          tags: server.tags,
          remark: server.remark,
        });
      if (!row) {
        throw new Error("Server not found");
      }

      if (data.proxyEnabled !== undefined) {
        const desc = getWorkloadEngineDescriptor("sing-box");
        const [existingWorkload] = await tx
          .select()
          .from(hostWorkload)
          .where(
            and(
              eq(hostWorkload.serverId, serverId),
              eq(hostWorkload.engine, "sing-box"),
              eq(hostWorkload.instanceKey, "default"),
            ),
          )
          .limit(1);
        if (existingWorkload) {
          await tx
            .update(hostWorkload)
            .set({ enabled: data.proxyEnabled })
            .where(eq(hostWorkload.id, existingWorkload.id));
        } else {
          await tx.insert(hostWorkload).values({
            id: randomUUID(),
            serverId,
            engine: "sing-box",
            instanceKey: "default",
            reconciler: desc.defaultReconciler,
            enabled: data.proxyEnabled,
            desiredVersion: existing.desiredSingBoxVersion,
            runtimeState: existing.runtimeState,
            reconcileState: data.proxyEnabled ? "pending" : "synced",
            systemdUnit: desc.defaultSystemdUnit,
            configPath: desc.defaultConfigPath,
          });
        }

        if (existing.proxyEnabled !== data.proxyEnabled) {
          const prevEffectiveServable =
            existing.enabled && existing.proxyEnabled;
          const change = await recordConfigChange(tx, {
            kind: "server",
            subjectId: serverId,
            prevRow: { enabled: prevEffectiveServable },
            serverIds: [serverId],
          });
          changedServerIds = change.serverIds;
        }
      }

      return row;
    });

    if (changedServerIds.length > 0) {
      await notifyAgentConfigChanged(
        changedServerIds,
        "server proxyEnabled changed",
      );
    }
    return updated;
  });
