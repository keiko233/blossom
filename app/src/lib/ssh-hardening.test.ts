import { describe, expect, it } from "vitest";

import {
  applySshHardening,
  checkSshdIncludeOrder,
  diffEffectiveSshd,
  earlierConflictingDropins,
  parseSshdConfigLines,
  parseSshSecurityAudit,
  renderSshdHardeningConfig,
  SSHD_HARDENING_PATH,
} from "./ssh-hardening";
import { indexOfCall, scriptedSession } from "./ssh-test-session";

function auditOutput(overrides: Record<string, string> = {}): string {
  const sections: Record<string, string> = {
    privilege: "sudo",
    systemd: "yes",
    login_user: "blossom-ops",
    sshd_t: [
      "port 22",
      "passwordauthentication yes",
      "kbdinteractiveauthentication no",
      "permitrootlogin yes",
      "permitemptypasswords no",
      "pubkeyauthentication yes",
    ].join("\n"),
    sshd_config:
      "12:Include /etc/ssh/sshd_config.d/*.conf\n40:PasswordAuthentication yes",
    dropins:
      "/etc/ssh/sshd_config.d/50-cloud-init.conf:PasswordAuthentication yes",
    authorized_keys: "blossom-ops 1\nroot 2\nalice 0",
    password_logins: "      3 alice",
    ssh_socket: "active",
    ssh_service: "ssh.service",
    ...overrides,
  };
  return Object.entries(sections)
    .map(([key, value]) => `@@${key}\n${value}`)
    .join("\n");
}

describe("security audit parser", () => {
  it("reports password auth, root login, other keys, password logins and socket activation", () => {
    const audit = parseSshSecurityAudit(auditOutput());
    expect(audit.effective).toMatchObject({
      passwordAuthentication: "yes",
      permitRootLogin: "yes",
      ports: [22],
    });
    expect(audit.otherUsersWithAuthorizedKeys).toEqual([
      { user: "root", keys: 2 },
    ]);
    expect(audit.recentPasswordLogins).toEqual([{ user: "alice", count: 3 }]);
    expect(audit.socketActivated).toBe(true);
    expect(audit.sshServiceUnit).toBe("ssh.service");
    expect(audit.findings.map((finding) => finding.id)).toEqual([
      "password_authentication_enabled",
      "root_login_with_password",
      "other_users_authorized_keys",
      "recent_password_logins",
      "ssh_socket_activation",
    ]);
    expect(audit.hardeningSupported).toBe(true);
  });

  it("flags empty passwords as critical and disables writes without systemd", () => {
    const audit = parseSshSecurityAudit(
      auditOutput({ sshd_t: "permitemptypasswords yes", systemd: "no" }),
    );
    expect(audit.findings[0]).toEqual({
      id: "permit_empty_passwords",
      severity: "critical",
    });
    expect(audit.hardeningSupported).toBe(false);
  });
});

describe("Include ordering", () => {
  it("accepts an Include before any managed directive", () => {
    expect(
      checkSshdIncludeOrder(
        parseSshdConfigLines(
          "12:Include /etc/ssh/sshd_config.d/*.conf\n40:PasswordAuthentication yes",
        ),
      ),
    ).toEqual({ ok: true });
  });

  it("rejects a managed directive that precedes the Include", () => {
    expect(
      checkSshdIncludeOrder(
        parseSshdConfigLines(
          "3:PermitRootLogin yes\n12:Include /etc/ssh/sshd_config.d/*.conf",
        ),
      ),
    ).toEqual({
      ok: false,
      reason: "conflict_before_include",
      directives: ["permitrootlogin"],
    });
  });

  it("rejects configs without the drop-in Include and ignores Match blocks", () => {
    expect(
      checkSshdIncludeOrder(
        parseSshdConfigLines("40:PasswordAuthentication yes"),
      ),
    ).toMatchObject({
      ok: false,
      reason: "no_include",
    });
    expect(
      checkSshdIncludeOrder(
        parseSshdConfigLines(
          "50:Match User x\n51:Include /etc/ssh/sshd_config.d/*.conf",
        ),
      ),
    ).toMatchObject({ ok: false, reason: "no_include" });
  });

  it("finds drop-ins that sort before 00-blossom-hardening.conf", () => {
    expect(
      earlierConflictingDropins(
        [
          "/etc/ssh/sshd_config.d/00-aaa.conf:PasswordAuthentication yes",
          "/etc/ssh/sshd_config.d/00-zzz.conf:",
          "/etc/ssh/sshd_config.d/50-cloud-init.conf:PasswordAuthentication yes",
        ].join("\n"),
      ),
    ).toEqual(["00-aaa.conf"]);
  });
});

describe("effective verification", () => {
  it("diffs desired against sshd -T -C output", () => {
    const desired = {
      passwordauthentication: "no",
      permitrootlogin: "prohibit-password",
    };
    expect(
      diffEffectiveSshd(
        "passwordauthentication no\npermitrootlogin without-password",
        desired,
      ),
    ).toEqual([]);
    expect(
      diffEffectiveSshd(
        "passwordauthentication yes\npermitrootlogin no",
        desired,
      ),
    ).toEqual(["passwordauthentication", "permitrootlogin"]);
  });

  it("renders a drop-in with only Blossom directives", () => {
    const config = renderSshdHardeningConfig(
      { disablePasswordAuthentication: true, permitRootLogin: "no" },
      "op-1; rm -rf /",
    );
    expect(config).toContain("PasswordAuthentication no");
    expect(config).toContain("PermitRootLogin no");
    expect(config).not.toContain(";");
  });
});

describe("applySshHardening dead-man switch", () => {
  const policy = {
    disablePasswordAuthentication: true,
    permitRootLogin: "prohibit-password" as const,
  };
  const verified =
    "passwordauthentication no\nkbdinteractiveauthentication no\npermitemptypasswords no\npermitrootlogin prohibit-password\npubkeyauthentication yes";

  function hostSession(options: { sshdTest?: number } = {}) {
    return scriptedSession([
      { match: /@@privilege/, stdout: auditOutput() },
      {
        match: /systemctl is-active blossom-rollback-op1\.timer/,
        stdout: "active\n",
      },
      { match: /sshd -t$/, exitCode: options.sshdTest ?? 0 },
      { match: /is-active --quiet blossom-rollback-op1\.timer/, exitCode: 0 },
    ]);
  }

  it("arms before writing, verifies on a fresh connection, then disarms", async () => {
    const session = hostSession();
    const fresh = scriptedSession([{ match: /sshd -T -C/, stdout: verified }]);
    const result = await applySshHardening({
      session,
      openVerifySession: async () => fresh,
      operationId: "op1",
      loginUser: "blossom-ops",
      policy,
      acknowledgePasswordLogins: true,
    });
    expect(result.applied).toMatchObject({ passwordauthentication: "no" });
    const arm = indexOfCall(
      session.calls,
      /systemd-run .*--on-active=90s .*--unit=blossom-rollback-op1/,
    );
    const write = indexOfCall(
      session.calls,
      /cat > \/etc\/ssh\/sshd_config\.d\/00-blossom-hardening\.conf\.tmp/,
    );
    const test = indexOfCall(session.calls, /sshd -t$/);
    const disarm = indexOfCall(
      session.calls,
      /systemctl stop blossom-rollback-op1\.timer/,
    );
    expect(arm).toBeGreaterThanOrEqual(0);
    expect(arm).toBeLessThan(write);
    expect(write).toBeLessThan(test);
    expect(test).toBeLessThan(disarm);
    expect(session.calls[write]!.stdin).toContain("PasswordAuthentication no");
    expect(fresh.calls[0]!.command).toContain("user='blossom-ops'");
    expect(fresh.closed).toBe(true);
    // Nothing ever touches the main sshd_config.
    expect(
      session.calls.some((call) =>
        /> \/etc\/ssh\/sshd_config(\s|$)/.test(call.command),
      ),
    ).toBe(false);
    expect(session.calls[arm]!.command).toContain(SSHD_HARDENING_PATH);
  });

  it("rolls back immediately when sshd -t fails", async () => {
    const session = hostSession({ sshdTest: 1 });
    await expect(
      applySshHardening({
        session,
        openVerifySession: async () => scriptedSession([]),
        operationId: "op1",
        loginUser: "blossom-ops",
        policy,
        acknowledgePasswordLogins: true,
      }),
    ).rejects.toMatchObject({
      code: "sshd_test_failed",
      status: "rolled_back",
    });
    expect(
      indexOfCall(
        session.calls,
        /systemctl start blossom-rollback-op1\.service/,
      ),
    ).toBeGreaterThan(0);
    expect(
      session.calls.some(
        (call) =>
          call.command.includes("systemctl reload") &&
          !call.command.includes("systemd-run"),
      ),
    ).toBe(false);
  });

  it("rolls back when the effective state does not match", async () => {
    const session = hostSession();
    await expect(
      applySshHardening({
        session,
        openVerifySession: async () =>
          scriptedSession([
            { match: /sshd -T -C/, stdout: "passwordauthentication yes" },
          ]),
        operationId: "op1",
        loginUser: "blossom-ops",
        policy,
        acknowledgePasswordLogins: true,
      }),
    ).rejects.toMatchObject({ code: "verify_mismatch", status: "rolled_back" });
    expect(
      indexOfCall(
        session.calls,
        /systemctl start blossom-rollback-op1\.service/,
      ),
    ).toBeGreaterThan(0);
  });

  it("refuses non-systemd hosts and unacknowledged password logins before arming", async () => {
    for (const [overrides, ack, code] of [
      [{ systemd: "no" }, true, "systemd_required"],
      [{}, false, "password_logins_present"],
      [
        {
          sshd_config:
            "3:PasswordAuthentication yes\n12:Include /etc/ssh/sshd_config.d/*.conf",
        },
        true,
        "dropin_overridden",
      ],
    ] as const) {
      const session = scriptedSession([
        { match: /@@privilege/, stdout: auditOutput(overrides) },
      ]);
      await expect(
        applySshHardening({
          session,
          openVerifySession: async () => scriptedSession([]),
          operationId: "op1",
          loginUser: "blossom-ops",
          policy,
          acknowledgePasswordLogins: ack,
        }),
      ).rejects.toMatchObject({ code });
      expect(indexOfCall(session.calls, /systemd-run/)).toBe(-1);
    }
  });
});
