import {
  type PinnedHostKey,
  SSH_AUTH_STRATEGIES,
  SSH_CA_KEY_STATUSES,
  SSH_CONNECTION_MODES,
  SSH_DEFAULT_PORT,
  SSH_DEFAULT_USERNAME,
  SSH_JOB_STATUSES,
  SSH_JUMP_CONNECTION_MODES,
  SSH_KEY_SCOPES,
  SSH_PRIVILEGE_PROFILES,
  SSH_PROFILE_STATUSES,
  type SshAuthStrategy,
  type SshCaKeyStatus,
  type SshConnectionMode,
  type SshErrorCode,
  type SshJobStatus,
  type SshKeyAlgorithm,
  type SshKeyScope,
  type SshPrivilegeProfile,
  type SshProfileStatus,
} from "@blossom/contracts/ssh";
import { sql } from "drizzle-orm";
import {
  type AnyPgColumn,
  boolean,
  check,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
} from "drizzle-orm/pg-core";

import { user } from "./auth-schema";
import { server } from "./proxy-schema";

/*
 * SSH and terminal integration (docs/spec/2026-11-29-ssh-terminal-integration).
 *
 * Only encrypted long-term key material is persisted: `private_key_ciphertext`
 * is an AES-256-GCM envelope from `lib/ssh-crypto.ts` (keyed by
 * `SSH_CREDENTIAL_MASTER_KEY`, `key_id` names that key, and the AAD binds the
 * row id and `key_version`). Ephemeral bootstrap passwords are never stored in
 * any table. DTOs never select ciphertext, and `security_audit_snapshot` is
 * read by its own query.
 */

const listSql = (values: readonly string[]) =>
  sql.raw(values.map((value) => `'${value}'`).join(", "));

const portCheck = (name: string, port: AnyPgColumn) =>
  check(name, sql`${port} BETWEEN 1 AND 65535`);

/**
 * Internal SSH certificate authority. At most one key is `active`; the
 * `previous` key stays trusted on hosts during an overlapping rotation, and
 * `revoked` keys are listed in the KRL.
 */
export const sshCaKey = pgTable(
  "ssh_ca_key",
  {
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    algorithm: text("algorithm")
      .$type<SshKeyAlgorithm>()
      .default("ssh-ed25519")
      .notNull(),
    publicKey: text("public_key").notNull(),
    fingerprintSha256: text("fingerprint_sha256").notNull().unique(),
    privateKeyCiphertext: text("private_key_ciphertext").notNull(),
    keyId: text("key_id").notNull(),
    keyVersion: integer("key_version").default(1).notNull(),
    status: text("status").$type<SshCaKeyStatus>().default("active").notNull(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    rotatedAt: timestamp("rotated_at"),
    revokedAt: timestamp("revoked_at"),
  },
  (table) => [
    uniqueIndex("ssh_ca_key_single_active_idx")
      .on(table.status)
      .where(sql`${table.status} = 'active'`),
    check(
      "ssh_ca_key_status_check",
      sql`${table.status} in (${listSql(SSH_CA_KEY_STATUSES)})`,
    ),
    check("ssh_ca_key_version_check", sql`${table.keyVersion} >= 1`),
  ],
);

export type SshCaKey = typeof sshCaKey.$inferSelect;
export type NewSshCaKey = typeof sshCaKey.$inferInsert;

/**
 * A registered `server-agent gateway`: the third principal beside admin
 * sessions and per-server agents. Its bearer token is stored hashed and is
 * never accepted by the agent API.
 */
/** @deprecated Removed in Phase 1 self-hosted migration; drop via Drizzle migration in Phase 2. */
export const sshGateway = pgTable("ssh_gateway", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  baseUrl: text("base_url").notNull(),
  // Static egress address pinned as `source-address` in issued certificates.
  egressIp: text("egress_ip"),
  tokenHash: text("token_hash").notNull().unique(),
  tokenPrefix: text("token_prefix").notNull(),
  enabled: boolean("enabled").default(true).notNull(),
  lastSeenAt: timestamp("last_seen_at"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at")
    .defaultNow()
    .$onUpdate(() => /* @__PURE__ */ new Date())
    .notNull(),
});

export type SshGateway = typeof sshGateway.$inferSelect;
export type NewSshGateway = typeof sshGateway.$inferInsert;

/** Per-server or shared static key for hosts not yet enrolled in the CA. */
export const sshKey = pgTable(
  "ssh_key",
  {
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    scope: text("scope").$type<SshKeyScope>().notNull(),
    algorithm: text("algorithm")
      .$type<SshKeyAlgorithm>()
      .default("ssh-ed25519")
      .notNull(),
    publicKey: text("public_key").notNull(),
    fingerprintSha256: text("fingerprint_sha256").notNull().unique(),
    privateKeyCiphertext: text("private_key_ciphertext").notNull(),
    keyId: text("key_id").notNull(),
    keyVersion: integer("key_version").default(1).notNull(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at")
      .defaultNow()
      .$onUpdate(() => /* @__PURE__ */ new Date())
      .notNull(),
    rotatedAt: timestamp("rotated_at"),
  },
  (table) => [
    check(
      "ssh_key_scope_check",
      sql`${table.scope} in (${listSql(SSH_KEY_SCOPES)})`,
    ),
    check("ssh_key_version_check", sql`${table.keyVersion} >= 1`),
  ],
);

export type SshKey = typeof sshKey.$inferSelect;
export type NewSshKey = typeof sshKey.$inferInsert;

/**
 * SSH access profile of one server (1:1, removed with the server). `host` is
 * explicit because `server.address` often names a CDN front. A jump server is
 * `restrict`ed so it cannot be deleted while another profile routes through
 * it; `deleteServerRecord` reports that case before the database does.
 */
export const serverSshProfile = pgTable(
  "server_ssh_profile",
  {
    serverId: text("server_id")
      .primaryKey()
      .references(() => server.id, { onDelete: "cascade" }),
    sshEnabled: boolean("ssh_enabled").default(true).notNull(),
    host: text("host").notNull(),
    port: integer("port").default(SSH_DEFAULT_PORT).notNull(),
    username: text("username").default(SSH_DEFAULT_USERNAME).notNull(),
    authStrategy: text("auth_strategy")
      .$type<SshAuthStrategy>()
      .default("ca")
      .notNull(),
    sshKeyId: text("ssh_key_id").references(() => sshKey.id, {
      onDelete: "restrict",
    }),
    privilegeProfile: text("privilege_profile")
      .$type<SshPrivilegeProfile>()
      .default("read_only")
      .notNull(),
    connectionMode: text("connection_mode")
      .$type<SshConnectionMode>()
      .default("direct")
      .notNull(),
    jumpServerId: text("jump_server_id").references(() => server.id, {
      onDelete: "restrict",
    }),
    pinnedHostKeys: jsonb("pinned_host_keys")
      .$type<PinnedHostKey[]>()
      .default([])
      .notNull(),
    status: text("status").$type<SshProfileStatus>().default("ready").notNull(),
    detectedOs: text("detected_os"),
    detectedArch: text("detected_arch"),
    detectedFirewall: text("detected_firewall"),
    securityAuditSnapshot: jsonb("security_audit_snapshot").$type<unknown>(),
    lastConnectedAt: timestamp("last_connected_at"),
    lastErrorCode: text("last_error_code").$type<SshErrorCode>(),
    lastErrorMessage: text("last_error_message"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at")
      .defaultNow()
      .$onUpdate(() => /* @__PURE__ */ new Date())
      .notNull(),
  },
  (table) => [
    index("server_ssh_profile_jump_server_idx").on(table.jumpServerId),
    index("server_ssh_profile_ssh_key_idx").on(table.sshKeyId),
    portCheck("server_ssh_profile_port_check", table.port),
    check(
      "server_ssh_profile_auth_strategy_check",
      sql`${table.authStrategy} in (${listSql(SSH_AUTH_STRATEGIES)})`,
    ),
    check(
      "server_ssh_profile_static_key_check",
      sql`${table.authStrategy} <> 'static_key' OR ${table.sshKeyId} IS NOT NULL`,
    ),
    check(
      "server_ssh_profile_privilege_check",
      sql`${table.privilegeProfile} in (${listSql(SSH_PRIVILEGE_PROFILES)})`,
    ),
    check(
      "server_ssh_profile_connection_mode_check",
      sql`${table.connectionMode} in (${listSql(SSH_CONNECTION_MODES)})`,
    ),
    check(
      "server_ssh_profile_jump_server_check",
      sql`${table.connectionMode} NOT IN (${listSql(SSH_JUMP_CONNECTION_MODES)}) OR ${table.jumpServerId} IS NOT NULL`,
    ),
    check(
      "server_ssh_profile_not_self_jump_check",
      sql`${table.jumpServerId} IS NULL OR ${table.jumpServerId} <> ${table.serverId}`,
    ),
    check(
      "server_ssh_profile_status_check",
      sql`${table.status} in (${listSql(SSH_PROFILE_STATUSES)})`,
    ),
  ],
);

export type ServerSshProfile = typeof serverSshProfile.$inferSelect;
export type NewServerSshProfile = typeof serverSshProfile.$inferInsert;

/**
 * Draft state of the SSH onboarding wizard. No `server` row exists until
 * connectivity is verified; expired drafts are garbage-collected by
 * `expires_at`. Only the hash of the bootstrap setup token is stored.
 */
export const sshOnboardingSession = pgTable(
  "ssh_onboarding_session",
  {
    id: text("id").primaryKey(),
    createdByUserId: text("created_by_user_id").references(() => user.id, {
      onDelete: "cascade",
    }),
    name: text("name").notNull(),
    address: text("address").notNull(),
    host: text("host").notNull(),
    port: integer("port").default(SSH_DEFAULT_PORT).notNull(),
    username: text("username").default(SSH_DEFAULT_USERNAME).notNull(),
    connectionMode: text("connection_mode")
      .$type<SshConnectionMode>()
      .default("direct")
      .notNull(),
    jumpServerId: text("jump_server_id").references(() => server.id, {
      onDelete: "cascade",
    }),
    privilegeProfile: text("privilege_profile")
      .$type<SshPrivilegeProfile>()
      .default("read_only")
      .notNull(),
    authStrategy: text("auth_strategy")
      .$type<SshAuthStrategy>()
      .default("ca")
      .notNull(),
    tempKeyId: text("temp_key_id").references(() => sshKey.id, {
      onDelete: "set null",
    }),
    setupTokenHash: text("setup_token_hash").unique(),
    pinnedHostKeys: jsonb("pinned_host_keys")
      .$type<PinnedHostKey[]>()
      .default([])
      .notNull(),
    expiresAt: timestamp("expires_at").notNull(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (table) => [
    index("ssh_onboarding_session_expires_idx").on(table.expiresAt),
    portCheck("ssh_onboarding_session_port_check", table.port),
    check(
      "ssh_onboarding_session_connection_mode_check",
      sql`${table.connectionMode} in (${listSql(SSH_CONNECTION_MODES)})`,
    ),
    check(
      "ssh_onboarding_session_jump_server_check",
      sql`${table.connectionMode} NOT IN (${listSql(SSH_JUMP_CONNECTION_MODES)}) OR ${table.jumpServerId} IS NOT NULL`,
    ),
    check(
      "ssh_onboarding_session_privilege_check",
      sql`${table.privilegeProfile} in (${listSql(SSH_PRIVILEGE_PROFILES)})`,
    ),
    check(
      "ssh_onboarding_session_auth_strategy_check",
      sql`${table.authStrategy} in (${listSql(SSH_AUTH_STRATEGIES)})`,
    ),
  ],
);

export type SshOnboardingSession = typeof sshOnboardingSession.$inferSelect;
export type NewSshOnboardingSession = typeof sshOnboardingSession.$inferInsert;

/**
 * Per-server lease for high-risk host operations. Acquired and renewed with a
 * single conditional statement (`neon-http` safe); an expired lease may be
 * taken over.
 */
export const serverOperationLock = pgTable("server_operation_lock", {
  serverId: text("server_id")
    .primaryKey()
    .references(() => server.id, { onDelete: "cascade" }),
  operationId: text("operation_id").notNull().unique(),
  operationType: text("operation_type").notNull(),
  lockedByUserId: text("locked_by_user_id").references(() => user.id, {
    onDelete: "set null",
  }),
  expiresAt: timestamp("expires_at").notNull(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
});

export type ServerOperationLock = typeof serverOperationLock.$inferSelect;
export type NewServerOperationLock = typeof serverOperationLock.$inferInsert;

/** Progress record of a long-running SSH job (audit, install, hardening). */
export const serverSshJob = pgTable(
  "server_ssh_job",
  {
    id: text("id").primaryKey(),
    serverId: text("server_id")
      .notNull()
      .references(() => server.id, { onDelete: "cascade" }),
    kind: text("kind").notNull(),
    status: text("status").$type<SshJobStatus>().default("queued").notNull(),
    stage: text("stage"),
    progressPayload: jsonb("progress_payload").$type<unknown>(),
    errorCode: text("error_code"),
    errorMessage: text("error_message"),
    createdByUserId: text("created_by_user_id").references(() => user.id, {
      onDelete: "set null",
    }),
    startedAt: timestamp("started_at"),
    completedAt: timestamp("completed_at"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at")
      .defaultNow()
      .$onUpdate(() => /* @__PURE__ */ new Date())
      .notNull(),
  },
  (table) => [
    index("server_ssh_job_server_created_idx").on(
      table.serverId,
      table.createdAt,
    ),
    check(
      "server_ssh_job_status_check",
      sql`${table.status} in (${listSql(SSH_JOB_STATUSES)})`,
    ),
  ],
);

export type ServerSshJob = typeof serverSshJob.$inferSelect;
export type NewServerSshJob = typeof serverSshJob.$inferInsert;
