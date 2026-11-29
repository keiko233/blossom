import type { SshPrivilegeProfile } from "@blossom/contracts/ssh";

/**
 * Renders the copyable onboarding script. The app never executes it. The
 * script installs the CA trust (or one static key), creates the login user,
 * validates any sudoers file with `visudo -cf` before installing it, and
 * uploads the host public keys with the one-time setup token.
 */

export interface SshBootstrapScriptOptions {
  draftId: string;
  setupToken: string;
  controlPlaneUrl: string;
  privilegeProfile: SshPrivilegeProfile;
  caPublicKeys: readonly string[];
  staticPublicKey?: string | null;
}

function singleQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

export function renderSshBootstrapScript(
  options: SshBootstrapScriptOptions,
): string {
  const principal = `blossom:${options.draftId}`;
  const baseUrl = options.controlPlaneUrl.replace(/\/+$/, "");
  const caKeys =
    options.caPublicKeys.length > 0
      ? options.caPublicKeys
      : ["# no active CA key; generate one in Blossom first"];

  const authBlock = options.staticPublicKey
    ? `install -d -m 0700 -o blossom-ops -g blossom-ops /home/blossom-ops/.ssh
cat > /home/blossom-ops/.ssh/authorized_keys <<'BLOSSOM_STATIC_KEY'
${options.staticPublicKey}
BLOSSOM_STATIC_KEY
chown blossom-ops:blossom-ops /home/blossom-ops/.ssh/authorized_keys
chmod 0600 /home/blossom-ops/.ssh/authorized_keys`
    : `install -d -m 0755 /etc/ssh/blossom
cat > /etc/ssh/blossom/trusted_user_ca_keys <<'BLOSSOM_CA_KEYS'
${caKeys.join("\n")}
BLOSSOM_CA_KEYS
chmod 0644 /etc/ssh/blossom/trusted_user_ca_keys
cat > /etc/ssh/blossom/authorized_principals_blossom-ops <<'BLOSSOM_PRINCIPALS'
${principal}
BLOSSOM_PRINCIPALS
chmod 0644 /etc/ssh/blossom/authorized_principals_blossom-ops
cat > /etc/ssh/sshd_config.d/10-blossom-ssh.conf <<'BLOSSOM_SSHD'
TrustedUserCAKeys /etc/ssh/blossom/trusted_user_ca_keys
AuthorizedPrincipalsFile /etc/ssh/blossom/authorized_principals_%u
BLOSSOM_SSHD
chmod 0644 /etc/ssh/sshd_config.d/10-blossom-ssh.conf
/usr/sbin/sshd -t
systemctl reload ssh 2>/dev/null || systemctl reload sshd 2>/dev/null || true`;

  const sudoers =
    options.privilegeProfile === "full_sudo"
      ? `SUDOERS_TMP="$(mktemp)"
cat > "$SUDOERS_TMP" <<'BLOSSOM_SUDOERS'
blossom-ops ALL=(ALL) NOPASSWD: ALL
BLOSSOM_SUDOERS
visudo -cf "$SUDOERS_TMP"
install -m 0440 -o root -g root "$SUDOERS_TMP" /etc/sudoers.d/90-blossom-ops
rm -f "$SUDOERS_TMP"`
      : `SUDOERS_TMP="$(mktemp)"
cat > "$SUDOERS_TMP" <<'BLOSSOM_SUDOERS'
blossom-ops ALL=(root) NOPASSWD: /usr/sbin/sshd -T
BLOSSOM_SUDOERS
visudo -cf "$SUDOERS_TMP"
install -m 0440 -o root -g root "$SUDOERS_TMP" /etc/sudoers.d/90-blossom-ops
rm -f "$SUDOERS_TMP"`;

  return `#!/usr/bin/env bash
# Blossom SSH onboarding bootstrap for draft ${options.draftId}.
# Review this script, then run it as root on the target host:
#   sudo bash blossom-ssh-bootstrap.sh
set -euo pipefail

BLOSSOM_URL=${singleQuote(baseUrl)}
SETUP_TOKEN=${singleQuote(options.setupToken)}
BLOSSOM_PRINCIPAL=${singleQuote(principal)}

if [ "$(id -u)" -ne 0 ]; then
  echo "run this script as root" >&2
  exit 1
fi

id -u blossom-ops >/dev/null 2>&1 || useradd --system --create-home --shell /bin/bash blossom-ops
usermod -aG systemd-journal blossom-ops 2>/dev/null || true
usermod -aG adm blossom-ops 2>/dev/null || true
install -d -m 0755 /run/sshd

${authBlock}

${sudoers}

HOST_KEYS_TMP="$(mktemp)"
python3 - "$HOST_KEYS_TMP" <<'BLOSSOM_HOST_KEYS'
import glob, json, sys
keys = []
for path in sorted(glob.glob("/etc/ssh/ssh_host_*_key.pub")):
    with open(path, "r", encoding="utf-8") as handle:
        keys.append(handle.read().strip())
json.dump({"hostKeys": keys}, open(sys.argv[1], "w", encoding="utf-8"))
BLOSSOM_HOST_KEYS
curl -fsS --retry 3 -X POST "$BLOSSOM_URL/api/ssh/onboarding/host-keys" \\
  -H "Authorization: Bearer $SETUP_TOKEN" \\
  -H "Content-Type: application/json" \\
  --data-binary @"$HOST_KEYS_TMP"
rm -f "$HOST_KEYS_TMP"

echo "Host keys uploaded. Return to Blossom and verify the connection."
`;
}
