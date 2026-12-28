import {
  SSH_USER_CERT_MAX_TTL_SECONDS,
  sshPrincipalForServer,
} from "@blossom/contracts/ssh";
import { createFileRoute } from "@tanstack/react-router";
import { and, eq, inArray } from "drizzle-orm";
import { timingSafeEqual } from "node:crypto";

import { db } from "@/db";
import { agentIdentity } from "@/db/agent-identity-schema";
import { automationJob, automationPlaybook } from "@/db/automation-schema";
import { serverSshProfile, sshKey } from "@/db/ssh-schema";
import { hostWorkload } from "@/db/workload-schema";
import { assertBootstrapOrigin } from "@/lib/agent-bootstrap";
import { AGENT_INSTALLER_REQUIRED_CAPABILITIES } from "@/lib/agent-installer-release";
import { resolveAutomationTargetHosts } from "@/lib/automation-queue";
import { getServerEnv } from "@/lib/env";
import { loadActiveSshCaKey } from "@/lib/ssh-ca";
import { decryptSshSecret, sshCredentialMasterKey } from "@/lib/ssh-crypto";
import {
  generateSshEd25519KeyPair,
  signSshUserCertificate,
} from "@/lib/ssh-keygen";
import { loadAndCompileHostGostConfig } from "@/orpc/proxy/gost-compiler";
import { createEnrollmentGrant } from "@/query/agent-identity-store";

const NO_STORE_HEADERS: HeadersInit = {
  "cache-control": "no-store",
};

/** Strictly within `SSH_USER_CERT_MAX_TTL_SECONDS` (300s) including 10s skew. */
const WORKER_CERT_BACKDATE_SECONDS = 10;
const WORKER_CERT_FORWARD_SECONDS =
  SSH_USER_CERT_MAX_TTL_SECONDS - WORKER_CERT_BACKDATE_SECONDS;

const SAFE_KNOWN_HOSTS_FIELD_RE = /^[^\r\n\t ]+$/;

const AGENT_ENROLLMENT_PLAYBOOK_SLUGS = new Set([
  "deploy-blossom-agent",
  "rebuild-proxy-host",
]);

function verifyWorkerBearer(
  request: Request,
  expected: string | undefined,
): Response | null {
  if (!expected) {
    return Response.json(
      { error: "automation_worker_disabled" },
      { status: 503, headers: NO_STORE_HEADERS },
    );
  }
  const header = request.headers.get("authorization") ?? "";
  const match = /^Bearer\s+(.+)$/i.exec(header);
  const actual = match?.[1];
  if (!actual) {
    return new Response(null, { status: 401, headers: NO_STORE_HEADERS });
  }
  const left = Buffer.from(actual);
  const right = Buffer.from(expected);
  if (left.length !== right.length || !timingSafeEqual(left, right)) {
    return new Response(null, { status: 401, headers: NO_STORE_HEADERS });
  }
  return null;
}

/**
 * Internal worker-only endpoint that mints per-host SSH credentials scoped
 * strictly to the target hosts of an active automation job:
 * - `ca` hosts receive ephemeral OpenSSH user certificates (TTL <= 300s).
 * - `static_key` hosts receive their decrypted static private key (`sshCertificate: null`).
 *
 * For `deploy-blossom-agent` and `rebuild-proxy-host` jobs (when not in check
 * mode and target is enabled + proxyEnabled), also mints a short-lived 15-min
 * one-time OAuth `enroll` / `replace` grant per host.
 *
 * For `deploy-gost-tunnel` jobs, compiles each target host's deterministic
 * `gost.json` and SHA-256 config hash so the worker delivers it atomically.
 *
 * Security boundary: `ansible-worker` NEVER receives `SSH_CREDENTIAL_MASTER_KEY`
 * or the CA private key.
 */
export const Route = createFileRoute(
  "/api/internal/automation/jobs/$jobId/credentials",
)({
  server: {
    handlers: {
      POST: async ({ params, request }) => {
        const env = getServerEnv();
        const denied = verifyWorkerBearer(request, env.AUTOMATION_WORKER_TOKEN);
        if (denied) return denied;

        try {
          const [job] = await db
            .select()
            .from(automationJob)
            .where(eq(automationJob.id, params.jobId))
            .limit(1);
          if (!job) {
            return Response.json(
              { error: "job_not_found" },
              { status: 404, headers: NO_STORE_HEADERS },
            );
          }
          if (job.status !== "queued" && job.status !== "running") {
            return Response.json(
              { error: "job_not_active", status: job.status },
              { status: 409, headers: NO_STORE_HEADERS },
            );
          }

          const resolvedTargets = await resolveAutomationTargetHosts(
            [],
            job.targetServerIds,
          );
          if (resolvedTargets.length === 0) {
            return Response.json(
              { error: "no_ssh_targets" },
              { status: 400, headers: NO_STORE_HEADERS },
            );
          }

          // Preserve explicit targetServerIds ordering (critical for receiver-first GOST deploys).
          const targetById = new Map(
            resolvedTargets.map((t) => [t.serverId, t]),
          );
          const targets = job.targetServerIds
            .map((id) => targetById.get(id))
            .filter((t): t is NonNullable<typeof t> => t !== undefined);
          for (const t of resolvedTargets) {
            if (!targets.some((existing) => existing.serverId === t.serverId)) {
              targets.push(t);
            }
          }

          const profileRows = await db
            .select({
              serverId: serverSshProfile.serverId,
              authStrategy: serverSshProfile.authStrategy,
              sshKeyId: serverSshProfile.sshKeyId,
            })
            .from(serverSshProfile)
            .where(
              inArray(
                serverSshProfile.serverId,
                targets.map((t) => t.serverId),
              ),
            );
          const profileByServer = new Map(
            profileRows.map((p) => [p.serverId, p]),
          );

          const needsCa = targets.some(
            (t) =>
              (profileByServer.get(t.serverId)?.authStrategy ?? "ca") === "ca",
          );
          const staticKeyIds = [
            ...new Set(
              targets
                .map((t) => profileByServer.get(t.serverId))
                .filter(
                  (p): p is NonNullable<typeof p> =>
                    p?.authStrategy === "static_key" && p.sshKeyId !== null,
                )
                .map((p) => p.sshKeyId!),
            ),
          ];

          const masterKey = sshCredentialMasterKey();
          let caRow: Awaited<ReturnType<typeof loadActiveSshCaKey>> | null =
            null;
          let caPrivateKeyPem: string | null = null;
          if (needsCa) {
            caRow = await loadActiveSshCaKey(db);
            caPrivateKeyPem = decryptSshSecret(
              caRow.privateKeyCiphertext,
              { kind: "ssh_ca_key", id: caRow.id, version: caRow.keyVersion },
              masterKey,
            );
          }

          const staticKeysById = new Map<string, string>();
          if (staticKeyIds.length > 0) {
            const keyRows = await db
              .select()
              .from(sshKey)
              .where(inArray(sshKey.id, staticKeyIds));
            for (const keyRow of keyRows) {
              const pem = decryptSshSecret(
                keyRow.privateKeyCiphertext,
                {
                  kind: "ssh_key",
                  id: keyRow.id,
                  version: keyRow.keyVersion,
                },
                masterKey,
              );
              staticKeysById.set(keyRow.id, pem);
            }
          }

          const now = new Date();
          const nowSeconds = Math.floor(now.getTime() / 1000);
          const validAfter = nowSeconds - WORKER_CERT_BACKDATE_SECONDS;
          const validBefore = nowSeconds + WORKER_CERT_FORWARD_SECONDS;

          let customYaml: string | null = null;
          if (job.playbookId) {
            const [pb] = await db
              .select({ yamlContent: automationPlaybook.yamlContent })
              .from(automationPlaybook)
              .where(eq(automationPlaybook.id, job.playbookId))
              .limit(1);
            customYaml = pb?.yamlContent ?? null;
          }

          const isRebuild = job.playbookSlug === "rebuild-proxy-host";
          const isGostDeploy = job.playbookSlug === "deploy-gost-tunnel";
          const destructiveConfirmed =
            job.extraVarsJson.confirm_destructive_reinstall === true;
          const allowReplace =
            isRebuild || job.extraVarsJson.confirm_replace === true;
          const shouldMintEnrollmentGrant =
            !job.checkMode &&
            AGENT_ENROLLMENT_PLAYBOOK_SLUGS.has(job.playbookSlug) &&
            (!isRebuild || destructiveConfirmed);

          const enrollmentOrigin = shouldMintEnrollmentGrant
            ? assertBootstrapOrigin(env.BETTER_AUTH_URL.replace(/\/$/, ""))
            : undefined;

          const gostWorkloadEnabledByServer = new Map<string, boolean>();
          if (isGostDeploy) {
            const workloadRows = await db
              .select({
                serverId: hostWorkload.serverId,
                enabled: hostWorkload.enabled,
              })
              .from(hostWorkload)
              .where(
                and(
                  inArray(
                    hostWorkload.serverId,
                    targets.map((t) => t.serverId),
                  ),
                  eq(hostWorkload.engine, "gost-v3"),
                  eq(hostWorkload.instanceKey, "default"),
                ),
              );
            for (const row of workloadRows) {
              gostWorkloadEnabledByServer.set(row.serverId, row.enabled);
            }
          }

          const knownHostsLines: string[] = [];
          const hostsPayload = [];
          for (const t of targets) {
            const profile = profileByServer.get(t.serverId);
            const authStrategy = profile?.authStrategy ?? "ca";

            let sshPrivateKeyPem: string;
            let sshCertificate: string | null;

            if (authStrategy === "static_key") {
              const keyId = profile?.sshKeyId;
              const staticPem = keyId ? staticKeysById.get(keyId) : undefined;
              if (!staticPem) {
                throw new Error(
                  `Server "${t.name}" uses static_key auth but its SSH key could not be loaded`,
                );
              }
              sshPrivateKeyPem = staticPem;
              sshCertificate = null;
            } else {
              if (!caRow || !caPrivateKeyPem) {
                throw new Error(
                  `Server "${t.name}" requires SSH CA authentication but no active CA key is loaded`,
                );
              }
              const ephemeralKey = generateSshEd25519KeyPair();
              const signed = signSshUserCertificate({
                caPrivateKeyPem,
                caPublicKey: caRow.publicKey,
                publicKey: ephemeralKey.publicKey,
                principals: [sshPrincipalForServer(t.serverId)],
                keyId: `blossom-automation:${job.id}:${t.serverId}`,
                validAfter,
                validBefore,
                criticalOptions: {},
                extensions: {},
              });
              sshPrivateKeyPem = ephemeralKey.privateKeyPem;
              sshCertificate = signed.certificate;
            }

            if (SAFE_KNOWN_HOSTS_FIELD_RE.test(t.sshHost)) {
              const hostPattern =
                t.sshPort === 22 ? t.sshHost : `[${t.sshHost}]:${t.sshPort}`;
              for (const pin of t.pinnedHostKeys) {
                if (
                  SAFE_KNOWN_HOSTS_FIELD_RE.test(pin.algorithm) &&
                  SAFE_KNOWN_HOSTS_FIELD_RE.test(pin.publicKey)
                ) {
                  knownHostsLines.push(
                    `${hostPattern} ${pin.algorithm} ${pin.publicKey}`,
                  );
                }
              }
            }

            let enrollmentGrant: string | undefined;
            if (shouldMintEnrollmentGrant && t.enabled && t.proxyEnabled) {
              const [activeIdentity] = await db
                .select({ id: agentIdentity.id })
                .from(agentIdentity)
                .where(
                  and(
                    eq(agentIdentity.serverId, t.serverId),
                    eq(agentIdentity.status, "active"),
                  ),
                )
                .limit(1);
              if (activeIdentity && !allowReplace) {
                throw new Error(
                  `Server "${t.name}" already has an active agent identity; set confirm_replace=true to replace it`,
                );
              }
              const { secret } = await createEnrollmentGrant(db, {
                serverId: t.serverId,
                mode: activeIdentity ? "replace" : "enroll",
                capabilities: [...AGENT_INSTALLER_REQUIRED_CAPABILITIES],
                release: null,
                createdById: job.triggeredByUserId,
                now,
              });
              enrollmentGrant = secret;
            }

            let gostPayload:
              | {
                  gostConfigJson: string;
                  gostConfigHash: string;
                  gostServiceCount: number;
                  gostWorkloadEnabled: boolean;
                  gostTlsCertificates: Array<{
                    certificateId: string;
                    fullchainPem: string;
                    privateKeyPem: string;
                  }>;
                }
              | undefined;
            if (isGostDeploy) {
              const compiled = await loadAndCompileHostGostConfig(
                t.serverId,
                db,
              );
              gostPayload = {
                gostConfigJson: `${JSON.stringify(compiled.config, null, 2)}\n`,
                gostConfigHash: compiled.configHash,
                gostServiceCount: compiled.serviceCount,
                gostWorkloadEnabled:
                  gostWorkloadEnabledByServer.get(t.serverId) ??
                  compiled.serviceCount > 0,
                gostTlsCertificates: compiled.tlsCertificates,
              };
            }

            hostsPayload.push({
              serverId: t.serverId,
              name: t.name,
              sshHost: t.sshHost,
              sshPort: t.sshPort,
              sshUsername: t.sshUsername,
              authStrategy,
              proxyEnabled: t.proxyEnabled,
              groupSlugs: t.groupSlugs,
              sshPrivateKeyPem,
              sshCertificate,
              ...(enrollmentGrant && enrollmentOrigin
                ? { enrollmentGrant, enrollmentOrigin }
                : {}),
              ...gostPayload,
            });
          }

          return Response.json(
            {
              jobId: job.id,
              playbookSlug: job.playbookSlug,
              checkMode: job.checkMode,
              extraVars: job.extraVarsJson,
              customYaml,
              expiresAt: new Date(validBefore * 1000).toISOString(),
              ssh: {
                caPublicKey: caRow?.publicKey ?? "",
                knownHosts: knownHostsLines.join("\n"),
              },
              hosts: hostsPayload,
            },
            { status: 200, headers: NO_STORE_HEADERS },
          );
        } catch (error) {
          return Response.json(
            {
              error: "credential_mint_failed",
              message:
                error instanceof Error
                  ? error.message
                  : "Failed to mint automation credentials",
            },
            { status: 503, headers: NO_STORE_HEADERS },
          );
        }
      },
    },
  },
});
