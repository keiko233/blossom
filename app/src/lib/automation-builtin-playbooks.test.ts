import { describe, expect, it } from "vitest";

import {
  assertSafeExtraVars,
  BUILTIN_PLAYBOOKS,
  getBuiltinPlaybook,
  scrubAutomationOutput,
} from "./automation-builtin-playbooks";

describe("automation-builtin-playbooks", () => {
  it("exposes all 6 core playbooks with unique slugs", () => {
    const slugs = BUILTIN_PLAYBOOKS.map((p) => p.slug);
    expect(new Set(slugs).size).toBe(slugs.length);
    expect(getBuiltinPlaybook("onboard-ssh")?.playbookFile).toBe(
      "onboard-ssh.yml",
    );
    expect(getBuiltinPlaybook("baseline-hardening")?.playbookFile).toBe(
      "baseline-hardening.yml",
    );
    expect(getBuiltinPlaybook("os-upgrade-reboot")?.playbookFile).toBe(
      "os-upgrade-reboot.yml",
    );
    expect(getBuiltinPlaybook("reinstall-os")?.playbookFile).toBe(
      "reinstall-os.yml",
    );
    expect(getBuiltinPlaybook("deploy-blossom-agent")?.playbookFile).toBe(
      "deploy-blossom-agent.yml",
    );
    expect(getBuiltinPlaybook("rebuild-proxy-host")?.playbookFile).toBe(
      "rebuild-proxy-host.yml",
    );
  });

  it("rejects secret-like keys, control overrides, and PEM private keys in extraVars", () => {
    expect(() =>
      assertSafeExtraVars({ enable_bbr: true, ssh_port: 22 }),
    ).not.toThrow();

    expect(() =>
      assertSafeExtraVars({ nested: { ansible_become_pass: "secret" } }),
    ).toThrow(/Control variable|forbidden/i);

    expect(() =>
      assertSafeExtraVars({
        note: "-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n-----END OPENSSH PRIVATE KEY-----",
      }),
    ).toThrow(/Private key/i);
  });

  it("scrubs private keys, enrollment grants, and bearer tokens from output", () => {
    const raw =
      "Authorization: Bearer tok_12345.abc\ngrant=egr_abcdefghijklmnopqrstuvwxyz0123456789\n-----BEGIN PRIVATE KEY-----\nSECRET\n-----END PRIVATE KEY-----";
    const scrubbed = scrubAutomationOutput(raw);
    expect(scrubbed).not.toContain("tok_12345");
    expect(scrubbed).not.toContain("SECRET");
    expect(scrubbed).not.toContain("abcdefghijklmnopqrstuvwxyz");
    expect(scrubbed).toContain("egr_[REDACTED]");
    expect(scrubbed).toContain("[REDACTED PRIVATE KEY]");
    expect(scrubbed).toContain("Bearer [REDACTED]");
  });
});
