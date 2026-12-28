import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

vi.mock("@tanstack/react-start", () => ({
  createServerOnlyFn: <T>(fn: T) => fn,
  createServerFn: () => {
    let validate = (input: unknown) => input;
    const builder = {
      middleware: () => builder,
      validator: (schema: { parse: (input: unknown) => unknown }) => {
        validate = (input) => schema.parse(input);
        return builder;
      },
      handler:
        (fn: (ctx: { data: unknown }) => unknown) =>
        (arg?: { data: unknown }) =>
          Promise.resolve().then(() => fn({ data: validate(arg?.data) })),
    };
    return builder;
  },
}));
const {
  ensureAdminMock,
  dbMock,
  buildAgentDesiredStateMock,
  loadAndCompileHostGostConfigMock,
} = vi.hoisted(() => ({
  ensureAdminMock: vi.fn(async () => ({
    user: { id: "admin", role: "admin", banned: false },
    session: {
      id: "sess-1",
      createdAt: new Date(),
      updatedAt: new Date(),
      expiresAt: new Date(Date.now() + 60_000),
      impersonatedBy: null as string | null,
    },
  })),
  dbMock: {
    select: vi.fn(),
  },
  buildAgentDesiredStateMock: vi.fn(),
  loadAndCompileHostGostConfigMock: vi.fn(),
}));
vi.mock("@/db", () => ({ db: dbMock }));
vi.mock("@/lib/admin-audit-middleware", () => ({ adminAudit: () => ({}) }));
vi.mock("@/lib/agent-notifications", () => ({
  notifyAgentConfigChanged: vi.fn(async () => undefined),
}));
vi.mock("@/lib/ensure-admin", () => ({
  ensureAdmin: ensureAdminMock,
}));
vi.mock("@/lib/automation-queue", () => ({
  enqueueAutomationJob: vi.fn(),
  resolveAutomationTargetHosts: vi.fn(async () => []),
}));
vi.mock("@/lib/ssh-server-session", () => ({
  loadServerSshTarget: vi.fn(async () => null),
  openServerSshSession: vi.fn(),
}));
vi.mock("@/orpc/proxy/agent-desired-state", () => ({
  buildAgentDesiredState: buildAgentDesiredStateMock,
}));
vi.mock("@/orpc/proxy/gost-compiler", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/orpc/proxy/gost-compiler")>();
  return {
    ...actual,
    loadAndCompileHostGostConfig: loadAndCompileHostGostConfigMock,
  };
});

import type { HostWorkload } from "@/db/workload-schema";

import {
  COMPILED_CONFIG_PREVIEW_QUERY_KEY,
  HOST_RUNTIME_SUMMARY_QUERY_KEY,
  previewHostWorkloadConfig,
  syncHostGostWorkload,
  toggleHostWorkload,
} from "./host-workloads";
import {
  buildGostSshReconcileScript,
  buildHostWorkloadDTOs,
  redactSingboxConfigForPreview,
} from "./host-workloads-service";

describe("host-workloads helpers", () => {
  it("exports stable query keys", () => {
    expect(HOST_RUNTIME_SUMMARY_QUERY_KEY).toEqual([
      "admin",
      "servers",
      "runtime-summary",
    ]);
    expect(COMPILED_CONFIG_PREVIEW_QUERY_KEY).toEqual([
      "admin",
      "servers",
      "config-preview",
    ]);
  });

  it("synthesizes sing-box, gost-v3, and extension_slot workloads seamlessly with zero backfill", () => {
    const dtos = buildHostWorkloadDTOs({
      server: {
        id: "srv-1",
        proxyEnabled: true,
        singBoxVersion: "1.11.4",
        desiredSingBoxVersion: "1.11.5",
        runtimeState: "running",
        configState: "applied",
        desiredConfigRevision: "3:sha256:aaa",
        appliedRevision: "3:sha256:aaa",
        desiredRevisionSeq: 3,
        appliedRevisionSeq: 3,
        lastAppliedAt: new Date("2026-12-28T00:00:00Z"),
        lastErrorMessage: null,
      },
      storedWorkloads: [],
      gostDesiredConfigHash: "sha256:empty",
      gostServiceCount: 0,
      claimedPortsByEngine: new Map([["sing-box", 2]]),
    });

    const singbox = dtos.find((w) => w.engine === "sing-box")!;
    expect(singbox).toMatchObject({
      serverId: "srv-1",
      tier: "builtin",
      enabled: true,
      installedVersion: "1.11.4",
      desiredVersion: "1.11.5",
      runtimeState: "running",
      reconcileState: "synced",
      converged: true,
      claimedPortCount: 2,
    });

    const gost = dtos.find((w) => w.engine === "gost-v3")!;
    expect(gost).toMatchObject({
      serverId: "srv-1",
      tier: "builtin",
      enabled: false,
      desiredConfigHash: "sha256:empty",
      appliedConfigHash: null,
      converged: false,
      claimedPortCount: 0,
    });

    const wireguard = dtos.find((w) => w.engine === "wireguard")!;
    expect(wireguard).toMatchObject({
      tier: "extension_slot",
      enabled: false,
      converged: false,
    });
  });

  it("marks gost-v3 converged only when enabled, running, synced, and hash matches", () => {
    const storedGost: HostWorkload = {
      id: "wl-1",
      serverId: "srv-1",
      engine: "gost-v3",
      instanceKey: "default",
      reconciler: "ssh-systemd",
      enabled: true,
      desiredVersion: "3.0.0",
      installedVersion: "3.0.0",
      desiredConfigHash: "sha256:abc",
      appliedConfigHash: "sha256:abc",
      runtimeState: "running",
      reconcileState: "synced",
      systemdUnit: "blossom-gost.service",
      configPath: "/etc/blossom/gost/config.json",
      lastReconciledAt: new Date("2026-12-28T01:00:00Z"),
      lastJobId: null,
      lastError: null,
      metadataJson: {},
      createdAt: new Date(),
      updatedAt: new Date(),
    };

    const synced = buildHostWorkloadDTOs({
      server: {
        id: "srv-1",
        proxyEnabled: false,
        singBoxVersion: null,
        desiredSingBoxVersion: null,
        runtimeState: "unknown",
        configState: "unknown",
        desiredConfigRevision: null,
        appliedRevision: null,
        desiredRevisionSeq: 0,
        appliedRevisionSeq: 0,
        lastAppliedAt: null,
        lastErrorMessage: null,
      },
      storedWorkloads: [storedGost],
      gostDesiredConfigHash: "sha256:abc",
      gostServiceCount: 2,
      claimedPortsByEngine: new Map([["gost-v3", 1]]),
    }).find((w) => w.engine === "gost-v3")!;
    expect(synced.converged).toBe(true);
    expect(synced.reconcileState).toBe("synced");

    // Hash drift immediately marks it pending & not converged.
    const drifted = buildHostWorkloadDTOs({
      server: {
        id: "srv-1",
        proxyEnabled: false,
        singBoxVersion: null,
        desiredSingBoxVersion: null,
        runtimeState: "unknown",
        configState: "unknown",
        desiredConfigRevision: null,
        appliedRevision: null,
        desiredRevisionSeq: 0,
        appliedRevisionSeq: 0,
        lastAppliedAt: null,
        lastErrorMessage: null,
      },
      storedWorkloads: [storedGost],
      gostDesiredConfigHash: "sha256:new-hash",
      gostServiceCount: 2,
      claimedPortsByEngine: new Map([["gost-v3", 1]]),
    }).find((w) => w.engine === "gost-v3")!;
    expect(drifted.converged).toBe(false);
    expect(drifted.reconcileState).toBe("pending");
  });

  it("deeply redacts sing-box credentials, Reality private keys, and PEM blocks", () => {
    const raw = {
      inbounds: [
        {
          type: "vless",
          tag: "node-1",
          users: [
            {
              name: "blz.1.node-1.sub-1",
              uuid: "550e8400-e29b-41d4-a716-446655440000",
              flow: "xtls-rprx-vision",
            },
          ],
          tls: {
            enabled: true,
            server_name: "example.com",
            reality: {
              enabled: true,
              private_key: "super-secret-x25519-privkey",
            },
          },
        },
        {
          type: "hysteria",
          users: [{ name: "u1", auth_str: "secret-auth-str" }],
        },
      ],
      outbounds: [
        {
          type: "trojan",
          password: "peer-password-123",
          auth: "secret-base-auth",
          pre_shared_key: "secret-wg-psk",
          tls: {
            certificate:
              "-----BEGIN CERTIFICATE-----\nMII...\n-----END CERTIFICATE-----",
          },
        },
      ],
    };

    const redacted = redactSingboxConfigForPreview(raw);
    const text = JSON.stringify(redacted);
    expect(text).not.toContain("550e8400-e29b-41d4-a716-446655440000");
    expect(text).not.toContain("super-secret-x25519-privkey");
    expect(text).not.toContain("secret-auth-str");
    expect(text).not.toContain("peer-password-123");
    expect(text).not.toContain("secret-base-auth");
    expect(text).not.toContain("secret-wg-psk");
    expect(text).not.toContain("MII...");
    expect(text).toContain("xtls-rprx-vision");
    expect(text).toContain("example.com");
  });

  it("builds safe SSH reconcile scripts for apply, stop, and check modes with checksums, certs, and umask 077", () => {
    const applyScript = buildGostSshReconcileScript({
      checkMode: false,
      serviceCount: 2,
      workloadEnabled: true,
    });
    expect(applyScript).toContain("checksums.txt");
    expect(applyScript).toContain("sha256sum -c -");
    expect(applyScript).toContain("$S sh -c 'umask 077 &&");
    expect(applyScript).toContain("/etc/blossom/gost/certs");
    expect(applyScript).toContain("0o644");
    expect(applyScript).toContain("0o600");
    expect(applyScript).toContain("/etc/blossom/gost/last-known-good.json");
    expect(applyScript).toContain("systemctl restart blossom-gost.service");
    expect(applyScript).toContain(
      "systemctl is-active --quiet blossom-gost.service",
    );

    const stopScript = buildGostSshReconcileScript({
      checkMode: false,
      serviceCount: 0,
      workloadEnabled: false,
    });
    expect(stopScript).toContain(
      "systemctl disable --now blossom-gost.service",
    );

    const checkScript = buildGostSshReconcileScript({
      checkMode: true,
      serviceCount: 2,
      workloadEnabled: true,
    });
    expect(checkScript).not.toContain("systemctl restart");

    expect(() =>
      buildGostSshReconcileScript({
        checkMode: false,
        serviceCount: 1,
        workloadEnabled: true,
        gostVersion: "3.0.0; rm -rf /",
      }),
    ).toThrow("Invalid GOST semver version");
    expect(() =>
      buildGostSshReconcileScript({
        checkMode: true,
        serviceCount: 1,
        workloadEnabled: true,
        gostVersion: "v3.0.0",
      }),
    ).toThrow("Invalid GOST semver version");

    // Verify generated scripts parse cleanly under POSIX `sh -n`.
    for (const script of [applyScript, stopScript, checkScript]) {
      const syntax = spawnSync("sh", ["-n"], {
        input: script,
        encoding: "utf8",
      });
      expect(syntax.status, syntax.stderr).toBe(0);
    }
  });

  it("stages config.json (0600) and certs (.crt 0644, .key 0600) via the embedded stdin JSON bundle script", () => {
    const tmpBase = mkdtempSync(join(tmpdir(), "blossom-gost-stage-"));
    try {
      const script = buildGostSshReconcileScript({
        checkMode: false,
        serviceCount: 1,
        workloadEnabled: true,
      });
      // Extract the multi-line `$S sh -c 'umask 077 && mkdir -p ...'` staging block and redirect `/etc/blossom/gost` to our temp dir.
      const match = /\$S sh -c 'umask 077 && mkdir -p[\s\S]*?"'/.exec(script);
      expect(match).not.toBeNull();
      const rewritten = match![0]
        .replace(/^\$S /, "")
        .replaceAll("/etc/blossom/gost", tmpBase);

      const bundle = JSON.stringify({
        configJson: '{"services":[]}\n',
        certs: [
          {
            id: "cert_edge-1",
            crt: "-----BEGIN CERTIFICATE-----\nCERT\n-----END CERTIFICATE-----\n",
            key: "-----BEGIN PRIVATE KEY-----\nKEY\n-----END PRIVATE KEY-----\n",
          },
        ],
      });
      execFileSync("sh", ["-c", rewritten], { input: bundle });

      expect(readFileSync(join(tmpBase, "config.json"), "utf8")).toBe(
        '{"services":[]}\n',
      );
      expect(statSync(join(tmpBase, "config.json")).mode & 0o777).toBe(0o600);
      expect(statSync(join(tmpBase, "certs")).mode & 0o777).toBe(0o700);
      expect(
        readFileSync(join(tmpBase, "certs", "cert_edge-1.crt"), "utf8"),
      ).toContain("CERT");
      expect(
        statSync(join(tmpBase, "certs", "cert_edge-1.crt")).mode & 0o777,
      ).toBe(0o644);
      expect(
        readFileSync(join(tmpBase, "certs", "cert_edge-1.key"), "utf8"),
      ).toContain("KEY");
      expect(
        statSync(join(tmpBase, "certs", "cert_edge-1.key")).mode & 0o777,
      ).toBe(0o600);
    } finally {
      rmSync(tmpBase, { recursive: true, force: true });
    }
  });

  it("emits structured warning tokens from previewHostWorkloadConfig for both gost-v3 and sing-box", async () => {
    const serverRow = {
      id: "srv-1",
      enabled: false,
      proxyEnabled: false,
      appliedRevision: null,
    };

    const makeSelectChain = (rows: unknown[]) => ({
      from: () => ({
        where: () => {
          const result = Promise.resolve(rows);
          return Object.assign(result, { limit: async () => rows });
        },
      }),
    });

    // 1. gost-v3 empty warning
    dbMock.select
      .mockReturnValueOnce(makeSelectChain([serverRow]))
      .mockReturnValueOnce(makeSelectChain([]));
    loadAndCompileHostGostConfigMock.mockResolvedValueOnce({
      config: { services: [] },
      configHash: "sha256:empty",
      serviceCount: 0,
      chainCount: 0,
      secrets: [],
      tlsCertificates: [],
    });

    const gostPreview = await previewHostWorkloadConfig({
      data: { serverId: "srv-1", engine: "gost-v3" },
    });
    expect(gostPreview.warnings).toEqual(["gost_empty"]);

    // 2. sing-box structured warnings
    dbMock.select
      .mockReturnValueOnce(makeSelectChain([serverRow]))
      .mockReturnValueOnce(
        makeSelectChain([
          {
            id: "node-1",
            name: "Edge VLESS",
            protocol: "vless",
            listenPort: 443,
            enabled: true,
          },
        ]),
      );
    buildAgentDesiredStateMock.mockResolvedValueOnce({
      config: { inbounds: "not-an-array" },
      materializedNodeIds: [],
      desiredRevision: "1:sha256:abc",
    });

    const sbPreview = await previewHostWorkloadConfig({
      data: { serverId: "srv-1", engine: "sing-box" },
    });
    expect(sbPreview.warnings).toContain("server_disabled");
    expect(sbPreview.warnings).toContain("proxy_disabled");
    expect(sbPreview.warnings).toContain(
      "zero_subscribers:Edge VLESS:vless:443",
    );
    expect(
      sbPreview.warnings.some((w) => w.startsWith("schema_invalid:")),
    ).toBe(true);
  });

  it("enforces SSH step-up auth in syncHostGostWorkload", async () => {
    ensureAdminMock.mockResolvedValueOnce({
      user: { id: "admin", role: "admin", banned: false },
      session: {
        id: "sess-imp",
        createdAt: new Date(),
        updatedAt: new Date(),
        expiresAt: new Date(Date.now() + 60_000),
        impersonatedBy: "other-admin",
      },
    });
    ensureAdminMock.mockResolvedValueOnce({
      user: { id: "admin", role: "admin", banned: false },
      session: {
        id: "sess-imp",
        createdAt: new Date(),
        updatedAt: new Date(),
        expiresAt: new Date(Date.now() + 60_000),
        impersonatedBy: "other-admin",
      },
    });

    await expect(
      syncHostGostWorkload({
        data: { serverId: "srv-1", method: "ssh", checkMode: false },
      }),
    ).rejects.toThrow("Impersonated sessions cannot access SSH");
  });

  it("refuses enabling reserved extension_slot engines in toggleHostWorkload", async () => {
    await expect(
      toggleHostWorkload({
        data: {
          serverId: "srv-1",
          engine: "wireguard",
          enabled: true,
        },
      }),
    ).rejects.toThrow("reserved extension slot");
  });
});
