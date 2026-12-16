import { createServerFn } from "@tanstack/react-start";
import { inArray } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { z } from "zod";

import { db } from "@/db";
import { hostGroup, hostGroupMember } from "@/db/host-group-schema";
import { server } from "@/db/proxy-schema";
import { serverSshProfile } from "@/db/ssh-schema";
import { adminAudit } from "@/lib/admin-audit-middleware";
import { ensureAdmin } from "@/lib/ensure-admin";
import { parseHostCsv } from "@/lib/host-csv-import";

const bulkImportHostsSchema = z
  .object({
    csv: z.string().min(1).max(256_000),
    defaultProxyEnabled: z.boolean().default(false),
  })
  .strict();

export interface BulkImportHostsResult {
  createdCount: number;
  createdGroupSlugs: string[];
  createdServerIds: string[];
}

/**
 * Atomically imports a batch of VPS hosts from CSV into `server`,
 * `server_ssh_profile`, `host_group`, and `host_group_member`.
 * Supports pure-SSH hosts (`proxyEnabled = false`) with zero `server-agent`
 * requirement.
 */
export const bulkImportHosts = createServerFn({ method: "POST" })
  .inputValidator(bulkImportHostsSchema)
  .middleware([
    adminAudit("server.bulk_import", {
      targetType: "server",
    }),
  ])
  .handler(async ({ data }): Promise<BulkImportHostsResult> => {
    await ensureAdmin();
    const parsed = parseHostCsv(data.csv, {
      defaultProxyEnabled: data.defaultProxyEnabled,
    });
    if (parsed.errors.length > 0) {
      throw new Error(
        `CSV validation failed on line ${parsed.errors[0]!.line}: ${parsed.errors[0]!.message}`,
      );
    }
    if (parsed.rows.length === 0) {
      throw new Error("No host rows found in CSV");
    }

    const allSlugs = [
      ...new Set(parsed.rows.flatMap((row) => row.groups)),
    ];

    return db.transaction(async (tx) => {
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
          const newGroups = missingSlugs.map((slug) => ({
            id: `hg_${randomUUID().replace(/-/g, "").slice(0, 16)}`,
            slug,
            name: slug,
          }));
          await tx.insert(hostGroup).values(newGroups);
          for (const g of newGroups) {
            groupIdBySlug.set(g.slug, g.id);
            createdGroupSlugs.push(g.slug);
          }
        }
      }

      const createdServerIds: string[] = [];
      const memberships: Array<{ groupId: string; serverId: string }> = [];

      for (const row of parsed.rows) {
        const serverId = randomUUID();
        createdServerIds.push(serverId);

        await tx.insert(server).values({
          id: serverId,
          name: row.name,
          address: row.host,
          remark: row.remark ?? null,
          enabled: true,
          proxyEnabled: row.proxyEnabled,
          tags: row.tags,
        });

        await tx.insert(serverSshProfile).values({
          serverId,
          sshEnabled: true,
          host: row.host,
          port: row.port,
          username: row.username,
          connectionMode: "direct",
          authStrategy: row.authStrategy,
          onboardingState: "unconfigured",
        });

        for (const slug of row.groups) {
          const groupId = groupIdBySlug.get(slug);
          if (groupId) {
            memberships.push({ groupId, serverId });
          }
        }
      }

      if (memberships.length > 0) {
        await tx
          .insert(hostGroupMember)
          .values(memberships)
          .onConflictDoNothing();
      }

      return {
        createdCount: createdServerIds.length,
        createdGroupSlugs,
        createdServerIds,
      };
    });
  });
