import type { NewAdminAuditLog } from "@/db/admin-audit-schema";
import { redactString, redactToJson } from "@/orpc/mcp/redact";

// Kept here, not beside the table, so client code can use the values without
// pulling the Drizzle schema into the browser bundle.
export const ADMIN_AUDIT_STATUSES = ["success", "error"] as const;
export type AdminAuditStatus = (typeof ADMIN_AUDIT_STATUSES)[number];

/** A JSON value: what the redactor emits and the jsonb columns hold. */
export type AuditJson =
  | string
  | number
  | boolean
  | null
  | AuditJson[]
  | { [key: string]: AuditJson };

/**
 * Every audited admin action. Names are stable (they are stored and filtered
 * by prefix), dotted `<family>.<verb>` in snake_case. Adding a server function
 * means adding its name here, which `admin-audit.test.ts` enforces.
 */
export const ADMIN_AUDIT_ACTIONS = [
  "user.create",
  "user.update",
  "user.set_password",
  "user.set_role",
  "user.ban",
  "user.unban",
  "user.delete",
  "user.bulk_update",
  "user.send_sign_in_link",
  "user.revoke_session",
  "user.revoke_sessions",
  "user.impersonate",
  "user.note_add",
  "user.note_delete",
  "subscription.create",
  "subscription.update",
  "subscription.delete",
  "subscription.bulk_update",
  "subscription.reset_credentials",
  "subscription.refresh_token",
  "plan.create",
  "plan.update",
  "plan.delete",
  "group.create",
  "group.update",
  "group.delete",
  "managed.rollout_retry",
  "managed.rollout_abort",
  "networking.peer_inbound_save",
  "networking.peer_inbound_delete",
  "networking.link_create",
  "networking.link_update",
  "networking.link_rotate_credential",
  "networking.link_delete",
  "networking.outbound_save",
  "networking.outbound_delete",
  "networking.custom_outbound_save",
  "networking.outbound_group_save",
  "networking.auto_bridge",
  "networking.rule_set_import",
  "networking.rule_set_fetch",
  "networking.rule_set_import_official",
  "networking.rule_set_create_custom",
  "networking.routing_save",
  "networking.rollout_plan",
  "networking.rollout_apply",
  "networking.port_forward_save",
  "networking.port_forward_delete",
  "networking.gost_tunnel_save",
  "networking.gost_tunnel_delete",
  "networking.gost_tunnel_deploy",
  "workload.toggle",
  "workload.sync_gost",
  "node.create",
  "node.update",
  "node.delete",
  "server.check_update",
  "server.create",
  "server.update",
  "server.delete",
  "server.metadata_update",
  "server.bulk_import",
  "server.regenerate_token",
  "server.log_policy_read",
  "server.log_policy_write",
  "server.log_policy_reset",
  "server.traffic_threshold",
  "server.traffic_suspend",
  "server.traffic_resume",
  "server.traffic_save",
  "server.traffic_delete",
  "server.traffic_align",
  "server.traffic_bypass",
  "server.traffic_suspend_admin",
  "server.traffic_resume_admin",
  "server.traffic_period_reset",
  "server.backup_token_enable",
  "server.backup_token_disable",
  "server.backup_token_reset",
  "server.pty_open",
  "server.pty_close",
  "server.ssh_pty_open",
  "server.ssh_pty_close",
  "server.ssh_sftp",
  "server.enrollment_grant_create",
  "server.onboarding_grant_create",
  "server.bootstrap_grant_create",
  "server.enrollment_grant_revoke",
  "server.agent_identity_revoke",
  "server.logs_open",
  "server.logs_subscribe",
  "server.logs_search",
  "server.logs_context",
  "server.logs_close",
  "certificate.create",
  "certificate.import",
  "certificate.delete",
  "certificate.renew",
  "certificate.reconcile",
  "certificate.continue_dns_challenge",
  "certificate.replace_material",
  "certificate.activate_pending",
  "certificate.discard_pending",
  "rule.create",
  "rule.update",
  "rule.delete",
  "rule.reorder",
  "announcement.create",
  "announcement.update",
  "announcement.delete",
  "redeem.batch_create",
  "redeem.codes_add",
  "redeem.batch_update",
  "redeem.code_update",
  "redeem.batch_delete",
  "audit.purge",
  "settings.update",
  "hostgroup.create",
  "hostgroup.update",
  "hostgroup.delete",
  "hostgroup.members_set",
  "ssh.key_generate",
  "ssh.key_import",
  "ssh.key_rotate",
  "ssh.key_delete",
  "ssh.ca_generate",
  "ssh.ca_rotate",
  "ssh.onboarding_create",
  "ssh.onboarding_script",
  "ssh.onboarding_commit",
  "ssh.onboarding_prune",
  "ssh.profile_update",
  "ssh.profile_toggle",
  "ssh.ticket_mint",
  "ssh.offboard",
  "ssh.security_audit",
  "ssh.hardening_apply",
  "ssh.firewall_inspect",
  "ssh.firewall_apply",
  "ssh.firewall_sync_node_ports",
  "ssh.agent_install",
  "ssh.logs_query",
  "ssh.sftp_list",
  "ssh.sftp_mutate",
  "automation.playbook_save",
  "automation.playbook_delete",
  "automation.job_create",
  "automation.job_retry",
  "automation.job_cancel",
  "automation.schedule_create",
  "automation.schedule_toggle",
  "automation.schedule_delete",
  "automation.host_rebuild",
] as const;

export type AdminAuditAction = (typeof ADMIN_AUDIT_ACTIONS)[number];

/** Families offered by the audit page's action filter (the dotted prefix). */
export const ADMIN_AUDIT_ACTION_FAMILIES = [
  "user",
  "subscription",
  "plan",
  "group",
  "networking",
  "node",
  "server",
  "certificate",
  "rule",
  "announcement",
  "redeem",
  "audit",
  "settings",
  "managed",
  "hostgroup",
  "ssh",
  "automation",
  "workload",
] as const;

export type AdminAuditActionFamily =
  (typeof ADMIN_AUDIT_ACTION_FAMILIES)[number];

export const ADMIN_AUDIT_TARGET_TYPES = [
  "user",
  "user_note",
  "subscription",
  "plan",
  "group",
  "node",
  "server",
  "certificate",
  "rule",
  "announcement",
  "redeem_batch",
  "redeem_code",
  "audit_log",
  "setting",
  "peer_inbound",
  "peer_link",
  "managed_outbound",
  "managed_config_version",
  "managed_rule_set_asset",
  "managed_rollout",
  "port_forward",
  "host_group",
  "ssh_key",
  "ssh_ca_key",
  "ssh_onboarding",
  "automation_playbook",
  "automation_job",
  "automation_schedule",
  "host_workload",
  "gost_tunnel",
] as const;

export type AdminAuditTargetType = (typeof ADMIN_AUDIT_TARGET_TYPES)[number];

/** `user.ban` -> `user`. */
export function getActionFamily(action: string): string {
  const dot = action.indexOf(".");
  return dot === -1 ? action : action.slice(0, dot);
}

/** What a target resolver can see once the server function has run. */
export interface AuditTargetContext {
  /** Raw client input: validation has not run yet, so treat it as unknown. */
  input: unknown;
  /** The handler's return value; undefined when it threw. */
  result: unknown;
}

export type AuditTargetResolver = (context: AuditTargetContext) => unknown;

export interface AdminAuditMeta {
  targetType?: AdminAuditTargetType;
  /** The affected record's id. Leave unset for bulk operations. */
  targetId?: AuditTargetResolver;
  /** Extra context stored beside the input, e.g. the ids of a bulk update. */
  metadata?: AuditTargetResolver;
}

function readPath(value: unknown, path: readonly string[]): unknown {
  let current = value;
  for (const key of path) {
    if (typeof current !== "object" || current === null) return undefined;
    current = (current as Record<string, unknown>)[key];
  }
  return current;
}

/** Target id read from the (raw) input, e.g. `fromInput("userId")`. */
export function fromInput(...path: string[]): AuditTargetResolver {
  return ({ input }) => readPath(input, path);
}

/** Target id read from the handler result, e.g. `fromResult("server", "id")`. */
export function fromResult(...path: string[]): AuditTargetResolver {
  return ({ result }) => readPath(result, path);
}

/**
 * Metadata of a bulk operation: the targeted ids and, when the handler
 * reports them, how many succeeded / failed / were skipped.
 */
export const bulkMetadata: AuditTargetResolver = ({ input, result }) => {
  const ids = readPath(input, ["ids"]);
  const summary: Record<string, unknown> = {
    ids: Array.isArray(ids) ? ids : [],
  };
  const succeeded = readPath(result, ["succeeded"]);
  if (typeof succeeded === "number") summary.succeeded = succeeded;
  for (const key of ["failed", "skipped"] as const) {
    const value = readPath(result, [key]);
    if (Array.isArray(value)) {
      summary[key] = value.map((entry) =>
        typeof entry === "object" && entry !== null && "id" in entry
          ? (entry as { id: unknown }).id
          : entry,
      );
    }
  }
  return summary;
};

/** Longest id / email / user-agent stored; anything past it is cut. */
const MAX_ID_LENGTH = 200;
const MAX_USER_AGENT_LENGTH = 512;
const MAX_IP_LENGTH = 64;
const MAX_ERROR_LENGTH = 1000;

const INPUT_LIMITS = {
  maxBytes: 8192,
  maxStringLength: 500,
  maxArrayItems: 50,
};
const METADATA_LIMITS = {
  maxBytes: 32768,
  maxStringLength: 500,
  maxArrayItems: 500,
};

/** Input as stored: secrets scrubbed, long strings / arrays / bodies cut. */
export function redactAuditInput(input: unknown): AuditJson {
  return input === undefined
    ? null
    : (redactToJson(input, INPUT_LIMITS) as AuditJson);
}

export function redactAuditMetadata(metadata: unknown): AuditJson {
  return metadata === undefined || metadata === null
    ? null
    : (redactToJson(metadata, METADATA_LIMITS) as AuditJson);
}

/** Error message as stored: secrets scrubbed and cut to length. */
export function redactAuditError(error: unknown): string {
  const message =
    error instanceof Error ? error.message : String(error ?? "Unknown error");
  return redactString(message, MAX_ERROR_LENGTH);
}

function toTargetId(value: unknown): string | null {
  if (typeof value === "number" && Number.isFinite(value)) {
    return String(value);
  }
  if (typeof value !== "string" || value.length === 0) return null;
  return value.slice(0, MAX_ID_LENGTH);
}

/** A resolver may throw on malformed raw input: that must never fail the audit. */
function safeResolve(
  resolver: AuditTargetResolver | undefined,
  context: AuditTargetContext,
): unknown {
  if (!resolver) return undefined;
  try {
    return resolver(context);
  } catch {
    return undefined;
  }
}

export interface BuildAuditRowParams {
  id: string;
  action: AdminAuditAction;
  meta?: AdminAuditMeta;
  input: unknown;
  result?: unknown;
  /** Set when the handler threw. */
  error?: unknown;
  failed: boolean;
  actor: { id: string; email: string | null };
  impersonatedBy?: string | null;
  ip?: string | null;
  userAgent?: string | null;
  durationMs: number;
}

/** Assembles the stored row: resolves the target and redacts everything. */
export function buildAdminAuditRow(
  params: BuildAuditRowParams,
): NewAdminAuditLog {
  const { meta = {}, failed } = params;
  const context: AuditTargetContext = {
    input: params.input,
    result: params.result,
  };
  const status: AdminAuditStatus = failed ? "error" : "success";

  return {
    id: params.id,
    actorUserId: params.actor.id,
    actorEmail: params.actor.email?.slice(0, MAX_ID_LENGTH) ?? null,
    action: params.action,
    targetType: meta.targetType ?? null,
    targetId: toTargetId(safeResolve(meta.targetId, context)),
    status,
    input: redactAuditInput(params.input),
    metadata: redactAuditMetadata(safeResolve(meta.metadata, context)),
    error: failed ? redactAuditError(params.error) : null,
    ip: params.ip?.slice(0, MAX_IP_LENGTH) ?? null,
    userAgent: params.userAgent?.slice(0, MAX_USER_AGENT_LENGTH) ?? null,
    impersonatedBy: params.impersonatedBy ?? null,
    durationMs: Math.max(0, Math.round(params.durationMs)),
  };
}
