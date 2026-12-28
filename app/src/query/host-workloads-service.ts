import type { HostWorkloadDTO } from "@blossom/contracts/gost";
import type { GostTargetValidationReason } from "@blossom/domain/gost-tunnel";
import {
  getWorkloadEngineDescriptor,
  isHostWorkloadConverged,
  listWorkloadEngineDescriptors,
  type WorkloadReconcileState,
  type WorkloadRuntimeState,
} from "@blossom/domain/host-workloads";
import { and, eq, sql } from "drizzle-orm";
import { randomUUID } from "node:crypto";

import { type Database, db } from "@/db";
import { automationJob, automationJobHost } from "@/db/automation-schema";
import { type HostWorkload, hostWorkload } from "@/db/workload-schema";
import {
  enqueueAutomationJob,
  resolveAutomationTargetHosts,
} from "@/lib/automation-queue";
import { execText } from "@/lib/ssh-exec";
import { nodeTransportProtocols } from "@/lib/ssh-firewall";
import {
  loadServerSshTarget,
  openServerSshSession,
} from "@/lib/ssh-server-session";
import { loadAndCompileHostGostConfig } from "@/orpc/proxy/gost-compiler";

export const DEFAULT_GOST_RELEASE_VERSION = "3.0.0";

const GOST_SEMVER_RE = /^\d+\.\d+\.\d+$/;

const SINGBOX_SECRET_KEY_RE =
  /^(password|passwd|uuid|auth|auth_str|pre_shared_key|private_key|privateKey|secret|token|passphrase|key|certificate)$/i;
const PEM_BLOCK_RE =
  /-----BEGIN [A-Z0-9 ]*(?:PRIVATE KEY|CERTIFICATE)-----[\s\S]*?-----END [A-Z0-9 ]*(?:PRIVATE KEY|CERTIFICATE)-----/;

export function gostValidationErrorMessage(
  reason: GostTargetValidationReason,
): string {
  switch (reason) {
    case "duplicate_claim_on_same_host":
      return "Two listeners in this tunnel claim the same port on the same host";
    case "self_target_collision":
      return "The tunnel cannot listen on the same host and port as its target sing-box node";
    case "udp_target_requires_udp_network":
      return "Targeting a UDP-only sing-box protocol requires UDP or TCP+UDP network mode";
    case "udp_target_requires_udp_connector":
      return "Targeting a UDP-only sing-box protocol requires UDP-capable hop connectors (relay or socks5)";
    case "managed_hop_missing_listen_port":
      return "Every managed Blossom relay hop endpoint must specify a listen port";
    case "subscription_expose_requires_target_node":
      return "Exposing a GOST tunnel in subscriptions requires targeting a Blossom sing-box node";
  }
}

/**
 * Deeply redacts sing-box user credentials, peer passwords, Reality private
 * keys, and inline PEM blocks before returning a compiled config preview.
 */
export function redactSingboxConfigForPreview(
  value: unknown,
  key?: string,
): unknown {
  if (typeof value === "string") {
    if (key && SINGBOX_SECRET_KEY_RE.test(key)) {
      return "[REDACTED]";
    }
    if (PEM_BLOCK_RE.test(value)) {
      return "[REDACTED]";
    }
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactSingboxConfigForPreview(item));
  }
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = redactSingboxConfigForPreview(v, k);
    }
    return out;
  }
  return value;
}

function deriveSingBoxReconcileState(srv: {
  proxyEnabled: boolean;
  configState: string;
  appliedRevision: string | null;
  desiredRevisionSeq: number;
  appliedRevisionSeq: number;
}): WorkloadReconcileState {
  if (!srv.proxyEnabled) return "synced";
  if (srv.configState === "rejected" || srv.configState === "apply_failed") {
    return "failed";
  }
  if (
    srv.configState === "applied" &&
    srv.appliedRevision !== null &&
    srv.appliedRevisionSeq >= srv.desiredRevisionSeq
  ) {
    return "synced";
  }
  return "pending";
}

export function protocolFromNodeSettings(
  protocol: string,
  settings: Record<string, unknown> | null | undefined,
): "tcp" | "udp" | "both" {
  const protos = nodeTransportProtocols(protocol, settings);
  if (protos.includes("tcp") && protos.includes("udp")) return "both";
  if (protos.includes("udp")) return "udp";
  return "tcp";
}

export function buildHostWorkloadDTOs(input: {
  server: {
    id: string;
    proxyEnabled: boolean;
    singBoxVersion: string | null;
    desiredSingBoxVersion: string | null;
    runtimeState: WorkloadRuntimeState;
    configState: string;
    desiredConfigRevision: string | null;
    appliedRevision: string | null;
    desiredRevisionSeq: number;
    appliedRevisionSeq: number;
    lastAppliedAt: Date | null;
    lastErrorMessage: string | null;
  };
  storedWorkloads: readonly HostWorkload[];
  gostDesiredConfigHash: string;
  gostServiceCount: number;
  claimedPortsByEngine: ReadonlyMap<string, number>;
}): HostWorkloadDTO[] {
  const storedByEngine = new Map(
    input.storedWorkloads
      .filter((w) => w.instanceKey === "default")
      .map((w) => [w.engine, w]),
  );

  return listWorkloadEngineDescriptors().map((desc): HostWorkloadDTO => {
    const stored = storedByEngine.get(desc.engine);
    const claimedPortCount = input.claimedPortsByEngine.get(desc.engine) ?? 0;

    if (desc.engine === "sing-box") {
      const srv = input.server;
      const enabled = srv.proxyEnabled;
      const reconcileState = deriveSingBoxReconcileState(srv);
      const runtimeState: WorkloadRuntimeState = srv.runtimeState;
      const desiredConfigHash =
        srv.desiredConfigRevision ?? stored?.desiredConfigHash ?? null;
      const appliedConfigHash =
        srv.appliedRevision ?? stored?.appliedConfigHash ?? null;
      const converged =
        enabled &&
        runtimeState === "running" &&
        reconcileState === "synced" &&
        appliedConfigHash !== null;

      return {
        id: stored?.id ?? null,
        serverId: srv.id,
        engine: "sing-box",
        tier: desc.tier,
        instanceKey: "default",
        reconciler: stored?.reconciler ?? desc.defaultReconciler,
        enabled,
        desiredVersion:
          srv.desiredSingBoxVersion ?? stored?.desiredVersion ?? null,
        installedVersion:
          srv.singBoxVersion ?? stored?.installedVersion ?? null,
        desiredConfigHash,
        appliedConfigHash,
        runtimeState,
        reconcileState,
        converged,
        systemdUnit: stored?.systemdUnit ?? desc.defaultSystemdUnit,
        configPath: stored?.configPath ?? desc.defaultConfigPath,
        installPlaybookSlug: desc.installPlaybookSlug,
        claimedPortCount,
        lastReconciledAt:
          srv.lastAppliedAt?.toISOString() ??
          stored?.lastReconciledAt?.toISOString() ??
          null,
        lastJobId: stored?.lastJobId ?? null,
        lastError: srv.lastErrorMessage ?? stored?.lastError ?? null,
      };
    }

    if (desc.engine === "gost-v3") {
      const enabled = stored?.enabled ?? input.gostServiceCount > 0;
      const desiredConfigHash = input.gostDesiredConfigHash;
      const appliedConfigHash = stored?.appliedConfigHash ?? null;
      const runtimeState: WorkloadRuntimeState =
        stored?.runtimeState ?? "unknown";
      let reconcileState: WorkloadReconcileState;
      if (
        stored?.reconcileState === "applying" ||
        stored?.reconcileState === "failed"
      ) {
        reconcileState = stored.reconcileState;
      } else if (appliedConfigHash && appliedConfigHash === desiredConfigHash) {
        reconcileState = "synced";
      } else if (!enabled && input.gostServiceCount === 0 && !stored) {
        reconcileState = "synced";
      } else {
        reconcileState = "pending";
      }
      const converged = isHostWorkloadConverged({
        enabled,
        desiredConfigHash,
        appliedConfigHash,
        runtimeState,
        reconcileState,
      });

      return {
        id: stored?.id ?? null,
        serverId: input.server.id,
        engine: "gost-v3",
        tier: desc.tier,
        instanceKey: "default",
        reconciler: stored?.reconciler ?? desc.defaultReconciler,
        enabled,
        desiredVersion: stored?.desiredVersion ?? DEFAULT_GOST_RELEASE_VERSION,
        installedVersion: stored?.installedVersion ?? null,
        desiredConfigHash,
        appliedConfigHash,
        runtimeState,
        reconcileState,
        converged,
        systemdUnit: stored?.systemdUnit ?? desc.defaultSystemdUnit,
        configPath: stored?.configPath ?? desc.defaultConfigPath,
        installPlaybookSlug: desc.installPlaybookSlug,
        claimedPortCount,
        lastReconciledAt: stored?.lastReconciledAt?.toISOString() ?? null,
        lastJobId: stored?.lastJobId ?? null,
        lastError: stored?.lastError ?? null,
      };
    }

    return {
      id: stored?.id ?? null,
      serverId: input.server.id,
      engine: desc.engine,
      tier: desc.tier,
      instanceKey: "default",
      reconciler: stored?.reconciler ?? desc.defaultReconciler,
      enabled: false,
      desiredVersion: stored?.desiredVersion ?? null,
      installedVersion: stored?.installedVersion ?? null,
      desiredConfigHash: stored?.desiredConfigHash ?? null,
      appliedConfigHash: stored?.appliedConfigHash ?? null,
      runtimeState: "unknown",
      reconcileState: "synced",
      converged: false,
      systemdUnit: desc.defaultSystemdUnit,
      configPath: desc.defaultConfigPath,
      installPlaybookSlug: desc.installPlaybookSlug,
      claimedPortCount,
      lastReconciledAt: null,
      lastJobId: null,
      lastError: null,
    };
  });
}

/**
 * Recomputes a host's compiled `gost.json` hash and updates (or creates) its
 * `host_workload(engine='gost-v3', instance_key='default')` row.
 */
export async function refreshHostGostDesiredState(
  serverId: string,
  database: Database = db,
): Promise<{ configHash: string; serviceCount: number }> {
  const compiled = await loadAndCompileHostGostConfig(serverId, database);
  const desc = getWorkloadEngineDescriptor("gost-v3");
  const [existing] = await database
    .select()
    .from(hostWorkload)
    .where(
      and(
        eq(hostWorkload.serverId, serverId),
        eq(hostWorkload.engine, "gost-v3"),
        eq(hostWorkload.instanceKey, "default"),
      ),
    )
    .limit(1);

  if (existing) {
    const inSync =
      existing.appliedConfigHash !== null &&
      existing.appliedConfigHash === compiled.configHash;
    await database
      .update(hostWorkload)
      .set({
        desiredConfigHash: compiled.configHash,
        enabled: compiled.serviceCount > 0 ? true : existing.enabled,
        reconcileState: inSync ? "synced" : "pending",
      })
      .where(eq(hostWorkload.id, existing.id));
  } else if (compiled.serviceCount > 0) {
    await database.insert(hostWorkload).values({
      id: randomUUID(),
      serverId,
      engine: "gost-v3",
      instanceKey: "default",
      reconciler: desc.defaultReconciler,
      enabled: true,
      desiredVersion: DEFAULT_GOST_RELEASE_VERSION,
      desiredConfigHash: compiled.configHash,
      appliedConfigHash: null,
      runtimeState: "unknown",
      reconcileState: "pending",
      systemdUnit: desc.defaultSystemdUnit,
      configPath: desc.defaultConfigPath,
    });
  }

  return {
    configHash: compiled.configHash,
    serviceCount: compiled.serviceCount,
  };
}

/**
 * Builds the atomic shell script executed over SSH to install/reconcile GOST v3
 * (`blossom-gost.service`). The compiled `gost.json` always arrives on stdin
 * so auth credentials never touch argv, process tables, or shell history.
 */
export function buildGostSshReconcileScript(options: {
  checkMode: boolean;
  serviceCount: number;
  workloadEnabled: boolean;
  gostVersion?: string;
}): string {
  const version = options.gostVersion ?? DEFAULT_GOST_RELEASE_VERSION;
  if (!GOST_SEMVER_RE.test(version)) {
    throw new Error("Invalid GOST semver version");
  }
  if (options.checkMode) {
    return [
      "set -eu",
      'if [ "$(id -u)" -eq 0 ]; then S=""; elif command -v sudo >/dev/null 2>&1 && sudo -n true 2>/dev/null; then S="sudo -n"; else S=""; fi',
      'echo "ARCH=$(uname -m)"',
      'if [ -x /usr/local/bin/gost ]; then echo "GOST_VERSION=$(/usr/local/bin/gost -V 2>&1 | head -n 1)"; else echo "GOST_VERSION=absent"; fi',
      'if [ -d /run/systemd/system ]; then echo "SYSTEMD=yes"; else echo "SYSTEMD=no"; fi',
      'if [ -f /etc/blossom/gost/config.json ]; then echo "CONFIG=present"; else echo "CONFIG=absent"; fi',
      'echo "ACTIVE=$(systemctl is-active blossom-gost.service 2>/dev/null || true)"',
    ].join("\n");
  }

  const shouldRun = options.serviceCount > 0 && options.workloadEnabled;
  const serviceUnit = [
    "[Unit]",
    "Description=Blossom Managed GOST v3 Tunnel Runtime",
    "After=network-online.target",
    "Wants=network-online.target",
    "",
    "[Service]",
    "Type=simple",
    "ExecStart=/usr/local/bin/gost -C /etc/blossom/gost/config.json",
    "Restart=on-failure",
    "RestartSec=3s",
    "LimitNOFILE=1048576",
    "",
    "[Install]",
    "WantedBy=multi-user.target",
  ].join("\\n");

  const stageBundlePython = [
    "import json, os, re, sys",
    "d = json.load(sys.stdin)",
    'os.makedirs("/etc/blossom/gost/certs", mode=0o700, exist_ok=True)',
    'os.chmod("/etc/blossom/gost/certs", 0o700)',
    'for c in d.get("certs", []):',
    '    cid = c["id"]',
    '    if not re.fullmatch(r"[A-Za-z0-9_-]+", cid):',
    '        raise SystemExit("invalid_cert_id")',
    '    for ext, field, mode in ((".crt", "crt", 0o644), (".key", "key", 0o600)):',
    '        dst = "/etc/blossom/gost/certs/" + cid + ext',
    '        tmp = dst + ".tmp"',
    "        fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)",
    '        with os.fdopen(fd, "w", encoding="utf-8") as f:',
    "            f.write(c[field])",
    "        os.chmod(tmp, mode)",
    "        os.replace(tmp, dst)",
    'cfg_tmp = "/etc/blossom/gost/config.json.tmp"',
    "fd = os.open(cfg_tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)",
    'with os.fdopen(fd, "w", encoding="utf-8") as f:',
    '    f.write(d["configJson"])',
    "os.chmod(cfg_tmp, 0o600)",
    'os.replace(cfg_tmp, "/etc/blossom/gost/config.json")',
  ]
    .join("\n")
    .replaceAll('"', '\\"');

  return [
    "set -eu",
    'if [ "$(id -u)" -eq 0 ]; then S=""; elif command -v sudo >/dev/null 2>&1 && sudo -n true 2>/dev/null; then S="sudo -n"; else echo "sudo_required" >&2; exit 2; fi',
    'if [ ! -d /run/systemd/system ]; then echo "systemd_required" >&2; exit 3; fi',
    'RAW_ARCH="$(uname -m)"',
    'case "$RAW_ARCH" in x86_64|amd64) ARCH="amd64" ;; aarch64|arm64) ARCH="arm64" ;; *) echo "unsupported_arch:$RAW_ARCH" >&2; exit 4 ;; esac',
    `if [ ! -x /usr/local/bin/gost ]; then`,
    `  TMP_DIR="$(mktemp -d)"`,
    `  trap 'rm -rf "$TMP_DIR"' EXIT`,
    `  ARCHIVE="gost_${version}_linux_\${ARCH}.tar.gz"`,
    `  curl -fsSL "https://github.com/go-gost/gost/releases/download/v${version}/\${ARCHIVE}" -o "$TMP_DIR/\${ARCHIVE}"`,
    `  curl -fsSL "https://github.com/go-gost/gost/releases/download/v${version}/checksums.txt" -o "$TMP_DIR/checksums.txt"`,
    `  EXPECTED_SUM="$(awk -v f="$ARCHIVE" '$2 == f { print $1 }' "$TMP_DIR/checksums.txt" | head -n 1)"`,
    `  if [ -z "$EXPECTED_SUM" ]; then echo "checksum_missing" >&2; exit 6; fi`,
    `  printf '%s  %s\\n' "$EXPECTED_SUM" "$TMP_DIR/$ARCHIVE" | sha256sum -c -`,
    `  tar -xzf "$TMP_DIR/$ARCHIVE" -C "$TMP_DIR"`,
    `  $S install -m 0755 "$TMP_DIR/gost" /usr/local/bin/gost`,
    `fi`,
    `$S sh -c 'umask 077 && mkdir -p /etc/blossom/gost /etc/blossom/gost/certs && chmod 0700 /etc/blossom/gost /etc/blossom/gost/certs && if [ -f /etc/blossom/gost/config.json ]; then cp -f /etc/blossom/gost/config.json /etc/blossom/gost/last-known-good.json && chmod 0600 /etc/blossom/gost/last-known-good.json; fi && python3 -c "${stageBundlePython}"'`,
    `$S sh -c 'umask 077 && printf "${serviceUnit}\\n" > /etc/systemd/system/blossom-gost.service && chmod 0644 /etc/systemd/system/blossom-gost.service'`,
    `$S systemctl daemon-reload`,
    ...(shouldRun
      ? [
          `$S systemctl enable blossom-gost.service >/dev/null 2>&1 || true`,
          `$S systemctl restart blossom-gost.service`,
          `sleep 1`,
          `if ! $S systemctl is-active --quiet blossom-gost.service; then`,
          `  if $S test -f /etc/blossom/gost/last-known-good.json; then`,
          `    $S cp -f /etc/blossom/gost/last-known-good.json /etc/blossom/gost/config.json`,
          `    $S chmod 0600 /etc/blossom/gost/config.json`,
          `    $S systemctl restart blossom-gost.service || true`,
          `  fi`,
          `  echo "service_inactive" >&2`,
          `  exit 5`,
          `fi`,
        ]
      : [
          `$S systemctl disable --now blossom-gost.service >/dev/null 2>&1 || true`,
        ]),
    'echo "GOST_VERSION=$(/usr/local/bin/gost -V 2>&1 | head -n 1)"',
  ].join("\n");
}

function extractInstalledGostVersion(stdout: string): string | null {
  const match = /^GOST_VERSION=(.+)$/m.exec(stdout);
  const raw = match?.[1]?.trim();
  if (!raw || raw === "absent") return null;
  const semver = /v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)/.exec(raw);
  return semver?.[1] ?? raw.slice(0, 64);
}

/**
 * Reconciles a single host's GOST v3 workload directly over SSH (`NodeSshEngine`).
 * Used by both `syncHostGostWorkload` and receiver-first `deployGostTunnel`.
 */
export async function reconcileHostGostOverSsh(
  serverId: string,
  options: { checkMode?: boolean; database?: Database } = {},
): Promise<
  | { ok: true; method: "ssh"; configHash: string }
  | { ok: false; reason: string; message: string }
> {
  const database = options.database ?? db;
  const checkMode = options.checkMode ?? false;

  const target = await loadServerSshTarget(serverId, database);
  if (!target || !target.sshEnabled) {
    return {
      ok: false,
      reason: "ssh_not_configured",
      message: "Host does not have an enabled SSH profile",
    };
  }
  if (!checkMode && target.privilegeProfile !== "full_sudo") {
    return {
      ok: false,
      reason: "privilege_required",
      message: "Syncing GOST over SSH requires the full_sudo privilege profile",
    };
  }

  const compiled = await loadAndCompileHostGostConfig(serverId, database);
  const desc = getWorkloadEngineDescriptor("gost-v3");

  const [existing] = await database
    .select()
    .from(hostWorkload)
    .where(
      and(
        eq(hostWorkload.serverId, serverId),
        eq(hostWorkload.engine, "gost-v3"),
        eq(hostWorkload.instanceKey, "default"),
      ),
    )
    .limit(1);

  const workloadEnabled = existing?.enabled ?? compiled.serviceCount > 0;
  let workloadId = existing?.id;
  if (!workloadId) {
    workloadId = randomUUID();
    await database.insert(hostWorkload).values({
      id: workloadId,
      serverId,
      engine: "gost-v3",
      instanceKey: "default",
      reconciler: "ssh-systemd",
      enabled: workloadEnabled,
      desiredVersion: DEFAULT_GOST_RELEASE_VERSION,
      desiredConfigHash: compiled.configHash,
      appliedConfigHash: null,
      runtimeState: "unknown",
      reconcileState: checkMode ? "pending" : "applying",
      systemdUnit: desc.defaultSystemdUnit,
      configPath: desc.defaultConfigPath,
    });
  } else if (!checkMode) {
    await database
      .update(hostWorkload)
      .set({
        desiredConfigHash: compiled.configHash,
        reconciler: "ssh-systemd",
        reconcileState: "applying",
      })
      .where(eq(hostWorkload.id, workloadId));
  }

  const script = buildGostSshReconcileScript({
    checkMode,
    serviceCount: compiled.serviceCount,
    workloadEnabled,
    gostVersion: existing?.desiredVersion ?? DEFAULT_GOST_RELEASE_VERSION,
  });

  const session = await openServerSshSession(target);
  try {
    const bundlePayload = JSON.stringify({
      configJson: `${JSON.stringify(compiled.config, null, 2)}\n`,
      certs: compiled.tlsCertificates.map((c) => ({
        id: c.certificateId,
        crt: c.fullchainPem,
        key: c.privateKeyPem,
      })),
    });
    const result = await execText(session, script, {
      stdin: checkMode ? undefined : bundlePayload,
      timeoutMs: 120_000,
    });

    if (result.exitCode !== 0) {
      const reason =
        result.exitCode === 2
          ? "sudo_required"
          : result.exitCode === 3
            ? "systemd_required"
            : result.exitCode === 4
              ? "unsupported_architecture"
              : result.exitCode === 5
                ? "service_inactive"
                : result.exitCode === 6
                  ? "checksum_verification_failed"
                  : "ssh_reconcile_failed";
      const message =
        reason === "service_inactive"
          ? "blossom-gost.service failed to stay active and was rolled back to last-known-good config"
          : `GOST SSH reconciliation failed (${reason})`;
      if (!checkMode) {
        await database
          .update(hostWorkload)
          .set({
            reconcileState: "failed",
            runtimeState: reason === "service_inactive" ? "failed" : "unknown",
            lastError: message,
          })
          .where(eq(hostWorkload.id, workloadId));
      }
      return { ok: false, reason, message };
    }

    const installedVersion = extractInstalledGostVersion(result.stdout);
    if (!checkMode) {
      const shouldRun = compiled.serviceCount > 0 && workloadEnabled;
      await database
        .update(hostWorkload)
        .set({
          appliedConfigHash: compiled.configHash,
          runtimeState: shouldRun ? "running" : "stopped",
          reconcileState: sql<WorkloadReconcileState>`CASE WHEN ${hostWorkload.desiredConfigHash} = ${compiled.configHash} THEN 'synced' ELSE 'pending' END`,
          reconciler: "ssh-systemd",
          ...(installedVersion ? { installedVersion } : {}),
          lastReconciledAt: new Date(),
          lastError: null,
        })
        .where(eq(hostWorkload.id, workloadId));
    }

    return { ok: true, method: "ssh", configHash: compiled.configHash };
  } catch (error) {
    const message =
      error instanceof Error ? error.message : "GOST SSH reconciliation failed";
    if (!checkMode) {
      await database
        .update(hostWorkload)
        .set({
          reconcileState: "failed",
          lastError: message.slice(0, 500),
        })
        .where(eq(hostWorkload.id, workloadId));
    }
    return { ok: false, reason: "ssh_reconcile_failed", message };
  } finally {
    await session.close().catch(() => undefined);
  }
}

/**
 * Enqueues a `deploy-gost-tunnel` Ansible automation job for one or more hosts
 * (in receiver-first order) and updates their `host_workload.lastJobId`.
 */
export async function queueGostAnsibleDeployment(input: {
  serverIds: readonly string[];
  checkMode: boolean;
  triggeredByUserId: string;
  database?: Database;
}): Promise<
  | { ok: true; jobId: string; hostCount: number }
  | { ok: false; reason: string; message: string }
> {
  const database = input.database ?? db;
  const targets = await resolveAutomationTargetHosts([], [...input.serverIds]);
  if (targets.length === 0) {
    return {
      ok: false,
      reason: "ssh_not_configured",
      message:
        "No SSH-enabled target hosts matched the requested GOST deployment",
    };
  }

  const targetById = new Map(targets.map((t) => [t.serverId, t]));
  const orderedTargets = input.serverIds
    .map((id) => targetById.get(id))
    .filter((t): t is NonNullable<typeof t> => t !== undefined);

  const desc = getWorkloadEngineDescriptor("gost-v3");
  const jobId = randomUUID();

  await database.transaction(async (tx) => {
    await tx.insert(automationJob).values({
      id: jobId,
      playbookId: null,
      playbookSlug: "deploy-gost-tunnel",
      status: "queued",
      targetGroupIds: [],
      targetServerIds: orderedTargets.map((t) => t.serverId),
      extraVarsJson: {},
      checkMode: input.checkMode,
      triggeredByUserId: input.triggeredByUserId,
    });

    await tx.insert(automationJobHost).values(
      orderedTargets.map((t) => ({
        id: randomUUID(),
        jobId,
        serverId: t.serverId,
        hostLabel: `${t.name} (${t.sshHost}:${t.sshPort})`,
        status: "pending" as const,
      })),
    );

    for (const t of orderedTargets) {
      const compiled = await loadAndCompileHostGostConfig(t.serverId, tx);
      const [existing] = await tx
        .select()
        .from(hostWorkload)
        .where(
          and(
            eq(hostWorkload.serverId, t.serverId),
            eq(hostWorkload.engine, "gost-v3"),
            eq(hostWorkload.instanceKey, "default"),
          ),
        )
        .limit(1);
      if (existing) {
        await tx
          .update(hostWorkload)
          .set({
            desiredConfigHash: compiled.configHash,
            reconciler: "ansible-systemd",
            lastJobId: jobId,
            ...(input.checkMode ? {} : { reconcileState: "applying" }),
          })
          .where(eq(hostWorkload.id, existing.id));
      } else {
        await tx.insert(hostWorkload).values({
          id: randomUUID(),
          serverId: t.serverId,
          engine: "gost-v3",
          instanceKey: "default",
          reconciler: "ansible-systemd",
          enabled: true,
          desiredVersion: DEFAULT_GOST_RELEASE_VERSION,
          desiredConfigHash: compiled.configHash,
          appliedConfigHash: null,
          runtimeState: "unknown",
          reconcileState: input.checkMode ? "pending" : "applying",
          systemdUnit: desc.defaultSystemdUnit,
          configPath: desc.defaultConfigPath,
          lastJobId: jobId,
        });
      }
    }
  });

  try {
    const pgBossJobId = await enqueueAutomationJob({
      jobId,
      playbookSlug: "deploy-gost-tunnel",
      playbookFile: "deploy-gost-tunnel.yml",
      checkMode: input.checkMode,
    });
    if (pgBossJobId) {
      await database
        .update(automationJob)
        .set({ pgBossJobId })
        .where(eq(automationJob.id, jobId));
    }
  } catch (error) {
    await database
      .update(automationJob)
      .set({
        status: "failed",
        finishedAt: new Date(),
        summaryMessage: `Failed to enqueue job: ${
          error instanceof Error ? error.message : "unknown error"
        }`,
      })
      .where(eq(automationJob.id, jobId));
    await database
      .update(hostWorkload)
      .set({
        reconcileState: sql<WorkloadReconcileState>`CASE WHEN ${hostWorkload.appliedConfigHash} IS NOT NULL AND ${hostWorkload.appliedConfigHash} = ${hostWorkload.desiredConfigHash} THEN 'synced' ELSE 'pending' END`,
      })
      .where(
        and(
          eq(hostWorkload.lastJobId, jobId),
          eq(hostWorkload.reconcileState, "applying"),
        ),
      );
    throw error;
  }

  return { ok: true, jobId, hostCount: orderedTargets.length };
}
