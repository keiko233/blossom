import { sshPrincipalForServer } from "@blossom/contracts/ssh";
import { createFileRoute } from "@tanstack/react-router";
import { eq } from "drizzle-orm";
import { timingSafeEqual } from "node:crypto";

import { db } from "@/db";
import {
  automationJob,
  automationPlaybook,
} from "@/db/automation-schema";
import { resolveAutomationTargetHosts } from "@/lib/automation-queue";
import { getServerEnv } from "@/lib/env";
import { loadActiveSshCaKey } from "@/lib/ssh-ca";
import { decryptSshSecret, sshCredentialMasterKey } from "@/lib/ssh-crypto";
import {
  generateSshEd25519KeyPair,
  signSshUserCertificate,
} from "@/lib/ssh-keygen";

const NO_STORE_HEADERS: HeadersInit = {
  "cache-control": "no-store",
};

const WORKER_CERT_TTL_SECONDS = 15 * 60;

function verifyWorkerBearer(request: Request, expected: string | undefined): Response | null {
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
 * Internal worker-only endpoint that mints an ephemeral 15-minute OpenSSH user
 * certificate scoped strictly to the target hosts of an active automation job.
 *
 * Security boundary: `ansible-worker` NEVER receives `SSH_CREDENTIAL_MASTER_KEY`
 * or the CA private key. It only receives a short-lived ephemeral keypair +
 * signed user certificate + pinned `known_hosts` for this job.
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

        const targets = await resolveAutomationTargetHosts(
          [],
          job.targetServerIds,
        );
        if (targets.length === 0) {
          return Response.json(
            { error: "no_ssh_targets" },
            { status: 400, headers: NO_STORE_HEADERS },
          );
        }

        const caRow = await loadActiveSshCaKey(db);
        const caPrivateKeyPem = decryptSshSecret(
          caRow.privateKeyCiphertext,
          { kind: "ssh_ca_key", id: caRow.id, version: caRow.keyVersion },
          sshCredentialMasterKey(),
        );

        const ephemeralKey = generateSshEd25519KeyPair();
        const nowSeconds = Math.floor(Date.now() / 1000);
        const validBefore = nowSeconds + WORKER_CERT_TTL_SECONDS;
        const principals = Array.from(
          new Set(targets.map((t) => sshPrincipalForServer(t.serverId))),
        );

        const signed = signSshUserCertificate({
          caPrivateKeyPem,
          caPublicKey: caRow.publicKey,
          publicKey: ephemeralKey.publicKey,
          principals,
          keyId: `blossom-automation:${job.id}`,
          validAfter: nowSeconds - 30,
          validBefore,
          criticalOptions: {},
          extensions: {},
        });

        let customYaml: string | null = null;
        if (job.playbookId) {
          const [pb] = await db
            .select({ yamlContent: automationPlaybook.yamlContent })
            .from(automationPlaybook)
            .where(eq(automationPlaybook.id, job.playbookId))
            .limit(1);
          customYaml = pb?.yamlContent ?? null;
        }

        const knownHostsLines: string[] = [];
        for (const host of targets) {
          const hostPattern =
            host.sshPort === 22
              ? host.sshHost
              : `[${host.sshHost}]:${host.sshPort}`;
          for (const pin of host.pinnedHostKeys) {
            knownHostsLines.push(
              `${hostPattern} ${pin.algorithm} ${pin.publicKey}`,
            );
          }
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
              privateKeyPem: ephemeralKey.privateKeyPem,
              publicKey: ephemeralKey.publicKey,
              certificate: signed.certificate,
              caPublicKey: caRow.publicKey,
              knownHosts: knownHostsLines.join("\n"),
            },
            hosts: targets.map((t) => ({
              serverId: t.serverId,
              name: t.name,
              sshHost: t.sshHost,
              sshPort: t.sshPort,
              sshUsername: t.sshUsername,
              proxyEnabled: t.proxyEnabled,
              groupSlugs: t.groupSlugs,
            })),
          },
          { status: 200, headers: NO_STORE_HEADERS },
        );
      },
    },
  },
});
