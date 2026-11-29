import { createServerFn } from "@tanstack/react-start";
import { desc, eq } from "drizzle-orm";

import { db } from "@/db";
import { sshGateway } from "@/db/ssh-schema";
import { fromInput, fromResult } from "@/lib/admin-audit";
import { adminAudit } from "@/lib/admin-audit-middleware";
import { ensureAdmin } from "@/lib/ensure-admin";
import {
  generateSshGatewayToken,
  hashSshGatewayToken,
} from "@/lib/ssh-gateway-auth";
import {
  createSshGatewaySchema,
  sshIdSchema,
  toggleSshGatewaySchema,
} from "@/lib/ssh-schemas";
import { toSshGatewayDTO, type SshGatewayDTO } from "@/query/ssh-dto";

export const SSH_GATEWAYS_QUERY_KEY = ["admin", "ssh-gateways"] as const;

export type { SshGatewayDTO } from "@/query/ssh-dto";

export const listSshGateways = createServerFn({ method: "GET" }).handler(
  async (): Promise<SshGatewayDTO[]> => {
    await ensureAdmin();
    const rows = await db
      .select()
      .from(sshGateway)
      .orderBy(desc(sshGateway.createdAt));
    return rows.map(toSshGatewayDTO);
  },
);

export const registerSshGateway = createServerFn({ method: "POST" })
  .middleware([
    adminAudit("ssh.gateway_create", {
      targetType: "ssh_gateway",
      targetId: fromResult("gateway", "id"),
    }),
  ])
  .validator(createSshGatewaySchema)
  .handler(async ({ data }) => {
    await ensureAdmin();
    const credential = generateSshGatewayToken();
    const [row] = await db
      .insert(sshGateway)
      .values({
        id: crypto.randomUUID(),
        name: data.name,
        baseUrl: data.baseUrl.replace(/\/+$/, ""),
        egressIp: data.egressIp ?? null,
        tokenHash: credential.hash,
        tokenPrefix: credential.prefix,
      })
      .returning();
    // Plaintext is returned once and only its hash is stored.
    return { gateway: toSshGatewayDTO(row!), token: credential.token };
  });

export const rotateSshGatewayToken = createServerFn({ method: "POST" })
  .middleware([
    adminAudit("ssh.gateway_rotate_token", {
      targetType: "ssh_gateway",
      targetId: fromInput("id"),
    }),
  ])
  .validator(sshIdSchema)
  .handler(async ({ data }) => {
    await ensureAdmin();
    const credential = generateSshGatewayToken();
    const [row] = await db
      .update(sshGateway)
      .set({
        tokenHash: credential.hash,
        tokenPrefix: credential.prefix,
      })
      .where(eq(sshGateway.id, data))
      .returning();
    if (!row) throw new Error("Not found");
    return { gateway: toSshGatewayDTO(row), token: credential.token };
  });

export const toggleSshGateway = createServerFn({ method: "POST" })
  .middleware([
    adminAudit("ssh.gateway_toggle", {
      targetType: "ssh_gateway",
      targetId: fromInput("id"),
    }),
  ])
  .validator(toggleSshGatewaySchema)
  .handler(async ({ data }) => {
    await ensureAdmin();
    const [row] = await db
      .update(sshGateway)
      .set({ enabled: data.enabled })
      .where(eq(sshGateway.id, data.id))
      .returning();
    if (!row) throw new Error("Not found");
    return toSshGatewayDTO(row);
  });

export const deleteSshGateway = createServerFn({ method: "POST" })
  .middleware([
    adminAudit("ssh.gateway_delete", {
      targetType: "ssh_gateway",
      targetId: fromInput("id"),
    }),
  ])
  .validator(sshIdSchema)
  .handler(async ({ data }) => {
    await ensureAdmin();
    const [row] = await db
      .delete(sshGateway)
      .where(eq(sshGateway.id, data))
      .returning();
    if (!row) throw new Error("Not found");
    return { id: row.id };
  });

/** Internal helper used when an operator pastes a token into env config. */
export function sshGatewayTokenHash(token: string): string {
  return hashSshGatewayToken(token);
}
