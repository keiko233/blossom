import { describe, expect, it } from "vitest";

import { renderSshBootstrapScript } from "./ssh-bootstrap-script";

const base = {
  draftId: "draft-1",
  setupToken: "onb_test_token",
  controlPlaneUrl: "https://blossom.example.com/",
  caPublicKeys: ["ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITestKey"],
};

describe("renderSshBootstrapScript", () => {
  it("installs CA trust, principals and uploads host keys", () => {
    const script = renderSshBootstrapScript({
      ...base,
      privilegeProfile: "read_only",
    });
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
  });

  it("renders root-equivalent sudo only for full_sudo", () => {
    const script = renderSshBootstrapScript({
      ...base,
      privilegeProfile: "full_sudo",
    });
    expect(script).toContain("visudo -cf");
    expect(script).toContain("blossom-ops ALL=(ALL) NOPASSWD: ALL");
  });

  it("installs one static key instead of CA trust when requested", () => {
    const script = renderSshBootstrapScript({
      ...base,
      privilegeProfile: "read_only",
      staticPublicKey: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIStatic",
    });
    expect(script).toContain("authorized_keys");
    expect(script).toContain("AAAAIStatic");
    expect(script).not.toContain("TrustedUserCAKeys");
  });

  it("escapes single quotes in the control-plane URL and token context", () => {
    const script = renderSshBootstrapScript({
      ...base,
      setupToken: "onb_'quoted'",
      privilegeProfile: "read_only",
    });
    expect(script).toContain(`'onb_'\\''quoted'\\'''`);
  });
});
