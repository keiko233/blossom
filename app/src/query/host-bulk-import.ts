import { createServerFn } from "@tanstack/react-start";
import { eq, inArray } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { z } from "zod";

import { db } from "@/db";
import { hostGroup, hostGroupMember } from "@/db/host-group-schema";
import { server } from "@/db/proxy-schema";
import { serverSshProfile, sshKey } from "@/db/ssh-schema";
import { adminAudit } from "@/lib/admin-audit-middleware";
import { ensureAdmin } from "@/lib/ensure-admin";
import { MAX_CSV_BYTES, parseHostCsv } from "@/lib/host-csv-import";

const bulkImportHostsSchema = z
  .object({
    csv: z.string().min(1).max(MAX_CSV_BYTES),
    defaultProxyEnabled: z.boolean().default(false),
    sshKeyId: z.string().min(1).max(128).optional(),
  })
  .strict();

export interface BulkImportHostsResult {
  createdCount: number;
  createdServerIds: string[];
  createdGroupSlugs: string[];
}

/**
 * Bulk-onboards VPS hosts from CSV into `server` + `server_ssh_profile` +
 * `host_group` / `host_group_member` inside a single PostgreSQL transaction.
 */
export const bulkImportHosts = createServerFn({ method: "POST" })
  .middleware([
    adminAudit("server.bulk_import", {
      targetType: "server",
      metadata: ({ result }) => {
        const res = result as BulkImportHostsResult | undefined;
        return res
          ? {
              createdCount: res.createdCount,
              createdServerIds: res.createdServerIds.slice(0, 50),
              createdGroupSlugs: res.createdGroupSlugs,
            }
          : {};
      },
    }),
  ])
  .validator(bulkImportHostsSchema)
  .handler(async ({ data }): Promise<BulkImportHostsResult> => {
    await ensureAdmin();

    const parsed = parseHostCsv(data.csv, {
      defaultProxyEnabled: data.defaultProxyEnabled,
    });
    if (parsed.errors.length > 0) {
      const preview = parsed.errors
        .slice(0, 5)
        .map((e) => `Line ${e.line}: ${e.message}`)
        .join("; ");
      throw new Error(`CSV validation failed: ${preview}`);
    }
    if (parsed.rows.length === 0) {
      throw new Error("CSV contains no host rows to import");
    }

    if (
      parsed.rows.some((row) => row.authStrategy === "static_key") &&
      !data.sshKeyId
    ) {
      throw new Error("Select a shared SSH key to import static_key hosts");
    }
    if (data.sshKeyId) {
      const [keyRow] = await db
        .select({ id: sshKey.id })
        .from(sshKey)
        .where(eq(sshKey.id, data.sshKeyId))
        .limit(1);
      if (!keyRow) {
        throw new Error("Selected SSH key not found");
      }
    }

    return db.transaction(async (tx) => {
      // 1. Check against existing DB servers to prevent duplicate imports.
      const existingServers = await tx
        .select({ name: server.name })
        .from(server);
      const existingNames = new Set(
        existingServers.map((s) => s.name.toLowerCase()),
      );
      const existingProfiles = await tx
        .select({ host: serverSshProfile.host, port: serverSshProfile.port })
        .from(serverSshProfile);
      const existingTargets = new Set(
        existingProfiles.map((p) => `${p.host.toLowerCase()}:${p.port}`),
      );

      for (const row of parsed.rows) {
        if (existingNames.has(row.name.toLowerCase())) {
          throw new Error(
            `Host name "${row.name}" already exists in the inventory`,
          );
        }
        const target = `${row.host.toLowerCase()}:${row.port}`;
        if (existingTargets.has(target)) {
          throw new Error(
            `SSH target "${target}" already exists in the inventory`,
          );
        }
      }

      // 2. Resolve or create all referenced host groups safely against races.
      const allSlugs = Array.from(
        new Set(parsed.rows.flatMap((row) => row.groups)),
      );
      const groupIdBySlug = new Map<string, string>();
      const createdGroupSlugs: string[] = [];

      if (allSlugs.length > 0) {
        const existingGroups = await tx
          .select({ id: hostGroup.id, slug: hostGroup.slug })
          .from(hostGroup)
          .where(inArray(hostGroup.slug, allSlugs));
        for (const g of existingGroups) {
          groupIdBySlug.set(g.slug, g.id);
        }

        const missingSlugs = allSlugs.filter((s) => !groupIdBySlug.has(s));
        if (missingSlugs.length > 0) {
          const inserted = await tx
            .insert(hostGroup)
            .values(
              missingSlugs.map((slug) => ({
                id: randomUUID(),
                slug,
                name: slug,
                variablesJson: {},
              })),
            )
            .onConflictDoNothing({ target: hostGroup.slug })
            .returning({ id: hostGroup.id, slug: hostGroup.slug });

          for (const g of inserted) {
            createdGroupSlugs.push(g.slug);
          }

          const resolvedGroups = await tx
            .select({ id: hostGroup.id, slug: hostGroup.slug })
            .from(hostGroup)
            .where(inArray(hostGroup.slug, allSlugs));
          for (const g of resolvedGroups) {
            groupIdBySlug.set(g.slug, g.id);
          }
        }
      }

      // 3. Batch-insert servers, SSH profiles, and group memberships.
      const serverRows: Array<typeof server.$inferInsert> = [];
      const profileRows: Array<typeof serverSshProfile.$inferInsert> = [];
      const memberRows: Array<{ groupId: string; serverId: string }> = [];
      const createdServerIds: string[] = [];

      for (const row of parsed.rows) {
        const serverId = randomUUID();
        createdServerIds.push(serverId);

        serverRows.push({
          id: serverId,
          name: row.name,
          address: row.host,
          remark: row.remark,
          enabled: true,
          proxyEnabled: row.proxyEnabled,
          tags: row.tags,
        });

        profileRows.push({
          serverId,
          sshEnabled: true,
          host: row.host,
          port: row.port,
          username: row.username,
          authStrategy: row.authStrategy,
          sshKeyId:
            row.authStrategy === "static_key" ? (data.sshKeyId ?? null) : null,
          privilegeProfile: "full_sudo",
          connectionMode: "direct",
        });

        for (const slug of row.groups) {
          const groupId = groupIdBySlug.get(slug);
          if (groupId) {
            memberRows.push({ groupId, serverId });
          }
        }
      }

      await tx.insert(server).values(serverRows);
      await tx.insert(serverSshProfile).values(profileRows);
      if (memberRows.length > 0) {
        await tx
          .insert(hostGroupMember)
          .values(memberRows)
          .onConflictDoNothing();
      }

      return {
        createdCount: createdServerIds.length,
        createdServerIds,
        createdGroupSlugs,
      };
    });
  });
