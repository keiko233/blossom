import {
  SSH_AUTH_STRATEGIES,
  SSH_CONNECTION_MODES,
  SSH_KEY_SCOPES,
  SSH_PRIVILEGE_PROFILES,
  pinnedHostKeysSchema,
} from "@blossom/contracts/ssh";
import { z } from "zod";

/**
 * Admin input schemas for the SSH control-plane server functions. DTOs and
 * ticket claims live in `@blossom/contracts/ssh`; these schemas only describe
 * what an administrator may submit.
 */

export const sshIdSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9._-]+$/, "identifiers must be URL-safe");

const sshHostSchema = z
  .string()
  .min(1)
  .max(253)
  .regex(/^[^\s/@]+$/, "host must not contain whitespace, '/' or '@'");

const sshUsernameSchema = z
  .string()
  .min(1)
  .max(32)
  .regex(
    /^[a-z_][a-z0-9_-]*\$?$/,
    "username must be a portable POSIX user name",
  );

const sshPortSchema = z.number().int().min(1).max(65535);

export const createSshGatewaySchema = z
  .object({
    name: z.string().trim().min(1).max(128),
    baseUrl: z
      .string()
      .url()
      .refine((value) => {
        const url = new URL(value);
        if (url.hostname === "localhost" || url.hostname === "127.0.0.1") {
          return url.protocol === "http:" || url.protocol === "https:";
        }
        return url.protocol === "https:";
      }, "gateway URLs must use https (localhost http is allowed)"),
    egressIp: z.union([z.ipv4(), z.ipv6()]).optional(),
  })
  .strict();

export const toggleSshGatewaySchema = z
  .object({
    id: sshIdSchema,
    enabled: z.boolean(),
  })
  .strict();

export const generateSshKeySchema = z
  .object({
    name: z.string().trim().min(1).max(128),
    scope: z.enum(SSH_KEY_SCOPES),
  })
  .strict();

export const generateSshCaKeySchema = z
  .object({
    name: z.string().trim().min(1).max(128).default("Blossom SSH CA"),
  })
  .strict();

export const createSshOnboardingDraftSchema = z
  .object({
    name: z.string().trim().min(1).max(128),
    address: z.string().trim().min(1).max(253),
    host: sshHostSchema,
    port: sshPortSchema.default(22),
    username: sshUsernameSchema.default("blossom-ops"),
    connectionMode: z.enum(SSH_CONNECTION_MODES).default("direct"),
    jumpServerId: sshIdSchema.nullable().optional(),
    privilegeProfile: z.enum(SSH_PRIVILEGE_PROFILES).default("read_only"),
    authStrategy: z.enum(SSH_AUTH_STRATEGIES).default("ca"),
    pinnedHostKeys: pinnedHostKeysSchema.optional(),
  })
  .strict()
  .superRefine((value, context) => {
    const jumpMode =
      value.connectionMode === "jump_agent" ||
      value.connectionMode === "jump_ssh";
    if (jumpMode && !value.jumpServerId) {
      context.addIssue({
        code: "custom",
        message: "jump connection modes require a jump server",
        path: ["jumpServerId"],
      });
    }
  });

export const sshOnboardingIdSchema = z.object({ id: sshIdSchema }).strict();

export const verifySshOnboardingSchema = z
  .object({
    id: sshIdSchema,
    /** Optional final manual pins when the upload route was not used. */
    pinnedHostKeys: pinnedHostKeysSchema.optional(),
  })
  .strict();

export const updateSshProfileSchema = z
  .object({
    serverId: sshIdSchema,
    host: sshHostSchema.optional(),
    port: sshPortSchema.optional(),
    username: sshUsernameSchema.optional(),
    authStrategy: z.enum(SSH_AUTH_STRATEGIES).optional(),
    sshKeyId: sshIdSchema.nullable().optional(),
    privilegeProfile: z.enum(SSH_PRIVILEGE_PROFILES).optional(),
    connectionMode: z.enum(SSH_CONNECTION_MODES).optional(),
    jumpServerId: sshIdSchema.nullable().optional(),
    pinnedHostKeys: pinnedHostKeysSchema.optional(),
  })
  .strict()
  .superRefine((value, context) => {
    if (value.authStrategy === "static_key" && value.sshKeyId === undefined) {
      context.addIssue({
        code: "custom",
        message: "static key authentication requires an SSH key",
        path: ["sshKeyId"],
      });
    }
    const jumpMode =
      value.connectionMode === "jump_agent" ||
      value.connectionMode === "jump_ssh";
    if (jumpMode && value.jumpServerId === undefined) {
      context.addIssue({
        code: "custom",
        message: "jump connection modes require a jump server",
        path: ["jumpServerId"],
      });
    }
    if (value.connectionMode === "direct" && value.jumpServerId !== undefined) {
      context.addIssue({
        code: "custom",
        message: "direct connections cannot set a jump server",
        path: ["jumpServerId"],
      });
    }
  });

export const toggleSshProfileSchema = z
  .object({
    serverId: sshIdSchema,
    sshEnabled: z.boolean(),
  })
  .strict();

export const mintSshSessionTicketSchema = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("gateway"),
      serverId: sshIdSchema,
      gatewayId: sshIdSchema,
      // Exec tickets bind a command chosen by the control plane, never the
      // browser, so only interactive channels can be minted here.
      channel: z.enum(["pty", "sftp"]),
    })
    .strict(),
  z
    .object({
      kind: z.literal("local_bridge"),
      serverId: sshIdSchema,
    })
    .strict(),
]);

export const sshProfileIdSchema = z.object({ serverId: sshIdSchema }).strict();
