import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";

import {
  buildSshBootstrapCommand,
  renderSshBootstrapScript,
} from "./ssh-bootstrap-script";

const base = {
  draftId: "draft-1",
  setupToken: "onb_test_token",
  controlPlaneUrl: "https://blossom.example.com/",
  caPublicKeys: ["ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITestKey"],
};

describe("buildSshBootstrapCommand", () => {
  it("builds a one-line curl install command with .sh suffix", () => {
    const result = buildSshBootstrapCommand({
      controlPlaneUrl: "https://blossom.example.com/",
      setupToken: "onb_12345678901234567890123456789012",
    });
    expect(result.installUrl).toBe(
      "https://blossom.example.com/api/ssh/onboarding/install/onb_12345678901234567890123456789012.sh",
    );
    expect(result.command).toBe(
      "curl -fsSL https://blossom.example.com/api/ssh/onboarding/install/onb_12345678901234567890123456789012.sh | sh",
    );
  });
});

describe("renderSshBootstrapScript", () => {
  it("installs CA trust, principals and uploads host keys without Python for non-root users", () => {
    const script = renderSshBootstrapScript({
      ...base,
      username: "blossom-ops",
      privilegeProfile: "read_only",
    });
    expect(script).toMatch(/^#!\/bin\/sh\n/);
    expect(script).not.toContain("python");
    expect(script).not.toContain("pipefail");
    expect(script).toContain("TrustedUserCAKeys");
    expect(script).toContain("AuthorizedPrincipalsFile");
    expect(script).toContain("blossom:draft-1");
    expect(script).toContain(base.caPublicKeys[0]);
    expect(script).toContain(
      'curl -fsS --retry 3 -X POST "$BLOSSOM_URL/api/ssh/onboarding/host-keys"',
    );
    expect(script).toContain("visudo -cf");
    expect(script).not.toContain("NOPASSWD: ALL");
    expect(script).toContain("NOPASSWD: /usr/sbin/sshd -T");
    execFileSync("sh", ["-n"], { input: script });
  });

  it("renders root-equivalent sudo only for non-root full_sudo", () => {
    const script = renderSshBootstrapScript({
      ...base,
      username: "blossom-ops",
      privilegeProfile: "full_sudo",
    });
    expect(script).toContain("visudo -cf");
    expect(script).toContain("blossom-ops ALL=(ALL) NOPASSWD: ALL");
    execFileSync("sh", ["-n"], { input: script });
  });

  it("idempotently appends a static key for root without creating users or sudoers", () => {
    const script = renderSshBootstrapScript({
      ...base,
      username: "root",
      privilegeProfile: "full_sudo",
      staticPublicKey: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIStatic",
    });
    expect(script).toContain("authorized_keys");
    expect(script).toContain("grep -qxF");
    expect(script).toContain("AAAAIStatic");
    expect(script).not.toContain("TrustedUserCAKeys");
    expect(script).not.toContain("useradd");
    expect(script).not.toContain("blossom-ops");
    expect(script).not.toContain("visudo");
    expect(script).toContain("TARGET_HOME=/root");
    execFileSync("sh", ["-n"], { input: script });
  });

  it("installs one static key instead of CA trust when requested", () => {
    const script = renderSshBootstrapScript({
      ...base,
      username: "blossom-ops",
      privilegeProfile: "read_only",
      staticPublicKey: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIStatic",
    });
    expect(script).toContain("authorized_keys");
    expect(script).toContain("grep -qxF");
    expect(script).toContain("AAAAIStatic");
    expect(script).not.toContain("TrustedUserCAKeys");
    execFileSync("sh", ["-n"], { input: script });
  });

  it("escapes single quotes in the control-plane URL and token context", () => {
    const script = renderSshBootstrapScript({
      ...base,
      username: "root",
      setupToken: "onb_'quoted'",
      privilegeProfile: "full_sudo",
    });
    expect(script).toContain(`'onb_'\\''quoted'\\'''`);
    execFileSync("sh", ["-n"], { input: script });
  });
});
