import { createServerFn } from "@tanstack/react-start";
import { asc, eq, inArray } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { z } from "zod";

import { db } from "@/db";
import { hostGroup, hostGroupMember } from "@/db/host-group-schema";
import { server } from "@/db/proxy-schema";
import { fromInput, fromResult } from "@/lib/admin-audit";
import { adminAudit } from "@/lib/admin-audit-middleware";
import { ensureAdmin } from "@/lib/ensure-admin";
import {
  HOST_GROUP_SLUG_REGEX,
  HOST_TAG_REGEX,
} from "@/lib/host-csv-import";

export const HOST_GROUPS_QUERY_KEY = ["admin", "host-groups"] as const;

const createHostGroupSchema = z
  .object({
    slug: z
      .string()
      .trim()
      .regex(
        HOST_GROUP_SLUG_REGEX,
        "Group slug must start with a lowercase letter and contain only a-z, 0-9, _ or -",
      ),
    name: z.string().trim().min(1).max(120),
    description: z.string().trim().max(500).nullable().optional(),
    parentId: z.string().min(1).nullable().optional(),
    color: z.string().trim().max(32).nullable().optional(),
    variablesJson: z.record(z.string(), z.unknown()).default({}),
  })
  .strict();

const updateHostGroupSchema = z
  .object({
    id: z.string().min(1),
    name: z.string().trim().min(1).max(120).optional(),
    description: z.string().trim().max(500).nullable().optional(),
    parentId: z.string().min(1).nullable().optional(),
    color: z.string().trim().max(32).nullable().optional(),
    variablesJson: z.record(z.string(), z.unknown()).optional(),
  })
  .strict();

const setHostGroupMembersSchema = z
  .object({
    groupId: z.string().min(1),
    serverIds: z.array(z.string().min(1)).max(1000),
  })
  .strict();

const updateHostMetadataSchema = z
  .object({
    serverId: z.string().min(1),
    proxyEnabled: z.boolean().optional(),
    tags: z.array(z.string().regex(HOST_TAG_REGEX)).max(32).optional(),
  })
  .strict();

const FORBIDDEN_VAR_KEY_PATTERN =
  /(password|secret|private_key|token|passphrase)/i;

function assertNoSecretVariables(vars: Record<string, unknown>): void {
  for (const key of Object.keys(vars)) {
    if (FORBIDDEN_VAR_KEY_PATTERN.test(key)) {
      throw new Error(
        `Group variable "${key}" looks like a secret; never store plaintext credentials in host_group variables`,
      );
    }
  }
}

/** Ensures setting `parentId` on `groupId` does not introduce a cycle. */
async function assertNoGroupCycle(
  groupId: string,
  parentId: string | null | undefined,
): Promise<void> {
  if (!parentId) return;
  if (parentId === groupId) {
    throw new Error("A host group cannot be its own parent");
  }
  const allGroups = await db
    .select({ id: hostGroup.id, parentId: hostGroup.parentId })
    .from(hostGroup);
  const parentById = new Map(allGroups.map((g) => [g.id, g.parentId]));
  if (!parentById.has(parentId)) {
    throw new Error("Parent host group not found");
  }
  let cursor: string | null | undefined = parentId;
  const visited = new Set<string>([groupId]);
  while (cursor) {
    if (visited.has(cursor)) {
      throw new Error("Host group hierarchy cannot contain cycles");
    }
    visited.add(cursor);
    cursor = parentById.get(cursor);
  }
}

export const listHostGroups = createServerFn({ method: "GET" }).handler(
  async () => {
    await ensureAdmin();
    const [groups, memberships] = await Promise.all([
      db.select().from(hostGroup).orderBy(asc(hostGroup.name)),
      db.select().from(hostGroupMember),
    ]);
    const membersByGroup = new Map<string, string[]>();
    for (const row of memberships) {
      const list = membersByGroup.get(row.groupId) ?? [];
      list.push(row.serverId);
      membersByGroup.set(row.groupId, list);
    }
    return groups.map((g) => ({
      ...g,
      serverIds: membersByGroup.get(g.id) ?? [],
    }));
  },
);

export const createHostGroup = createServerFn({ method: "POST" })
  .inputValidator(createHostGroupSchema)
  .middleware([
    adminAudit("host_group.create", {
      targetType: "host_group",
      targetId: fromResult("id"),
    }),
  ])
  .handler(async ({ data }) => {
    await ensureAdmin();
    assertNoSecretVariables(data.variablesJson);
    const id = `hg_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
    if (data.parentId) {
      await assertNoGroupCycle(id, data.parentId);
    }
    const [created] = await db
      .insert(hostGroup)
      .values({
        id,
        slug: data.slug,
        name: data.name,
        description: data.description ?? null,
        parentId: data.parentId ?? null,
        color: data.color ?? null,
        variablesJson: data.variablesJson,
      })
      .returning();
    return created!;
  });

export const updateHostGroup = createServerFn({ method: "POST" })
  .inputValidator(updateHostGroupSchema)
  .middleware([
    adminAudit("host_group.update", {
      targetType: "host_group",
      targetId: fromInput("id"),
    }),
  ])
  .handler(async ({ data }) => {
    await ensureAdmin();
    if (data.variablesJson) {
      assertNoSecretVariables(data.variablesJson);
    }
    if (data.parentId !== undefined) {
      await assertNoGroupCycle(data.id, data.parentId);
    }
    const [updated] = await db
      .update(hostGroup)
      .set({
        ...(data.name !== undefined ? { name: data.name } : {}),
        ...(data.description !== undefined
          ? { description: data.description }
          : {}),
        ...(data.parentId !== undefined ? { parentId: data.parentId } : {}),
        ...(data.color !== undefined ? { color: data.color } : {}),
        ...(data.variablesJson !== undefined
          ? { variablesJson: data.variablesJson }
          : {}),
      })
      .where(eq(hostGroup.id, data.id))
      .returning();
    if (!updated) throw new Error("Host group not found");
    return updated;
  });

export const deleteHostGroup = createServerFn({ method: "POST" })
  .inputValidator(z.object({ id: z.string().min(1) }).strict())
  .middleware([
    adminAudit("host_group.delete", {
      targetType: "host_group",
      targetId: fromInput("id"),
    }),
  ])
  .handler(async ({ data }) => {
    await ensureAdmin();
    const [deleted] = await db
      .delete(hostGroup)
      .where(eq(hostGroup.id, data.id))
      .returning({ id: hostGroup.id });
    if (!deleted) throw new Error("Host group not found");
    return deleted;
  });

export const setHostGroupMembers = createServerFn({ method: "POST" })
  .inputValidator(setHostGroupMembersSchema)
  .middleware([
    adminAudit("host_group.members.set", {
      targetType: "host_group",
      targetId: fromInput("groupId"),
    }),
  ])
  .handler(async ({ data }) => {
    await ensureAdmin();
    const uniqueServerIds = [...new Set(data.serverIds)];
    await db.transaction(async (tx) => {
      const [group] = await tx
        .select({ id: hostGroup.id })
        .from(hostGroup)
        .where(eq(hostGroup.id, data.groupId))
        .limit(1);
      if (!group) throw new Error("Host group not found");

      if (uniqueServerIds.length > 0) {
        const existingServers = await tx
          .select({ id: server.id })
          .from(server)
          .where(inArray(server.id, uniqueServerIds));
        if (existingServers.length !== uniqueServerIds.length) {
          throw new Error("One or more specified hosts do not exist");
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

export const updateHostMetadata = createServerFn({ method: "POST" })
  .inputValidator(updateHostMetadataSchema)
  .middleware([
    adminAudit("server.metadata.update", {
      targetType: "server",
      targetId: fromInput("serverId"),
    }),
  ])
  .handler(async ({ data }) => {
    await ensureAdmin();
    const [updated] = await db
      .update(server)
      .set({
        ...(data.proxyEnabled !== undefined
          ? { proxyEnabled: data.proxyEnabled }
          : {}),
        ...(data.tags !== undefined ? { tags: [...new Set(data.tags)] } : {}),
      })
      .where(eq(server.id, data.serverId))
      .returning({
        id: server.id,
        proxyEnabled: server.proxyEnabled,
        tags: server.tags,
      });
    if (!updated) throw new Error("Host not found");
    return updated;
  });
