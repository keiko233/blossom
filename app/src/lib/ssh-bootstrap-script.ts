import type { SshPrivilegeProfile } from "@blossom/contracts/ssh";

/**
 * Renders the onboarding bootstrap script served at
 * `GET /api/ssh/onboarding/install/<token>.sh`. The app never executes it.
 * The script is POSIX `sh` with no Python dependency: it installs the CA trust
 * (or one static key), creates the login user, validates any sudoers file with
 * `visudo -cf` before installing it, and uploads the host public keys with the
 * one-time setup token.
 */

export const SSH_ONBOARDING_TOKEN_PATTERN = /^onb_[A-Za-z0-9_-]{32}$/;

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

export function buildSshBootstrapCommand(input: {
  controlPlaneUrl: string;
  setupToken: string;
}): {
  installUrl: string;
  command: string;
} {
  const baseUrl = input.controlPlaneUrl.replace(/\/+$/, "");
  const installUrl = `${baseUrl}/api/ssh/onboarding/install/${encodeURIComponent(input.setupToken)}.sh`;
  return {
    installUrl,
    command: `curl -fsSL ${installUrl} | sh`,
  };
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
    : `install -d -m 0755 /etc/ssh/blossom /etc/ssh/sshd_config.d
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
SSHD_BIN="$(command -v sshd || echo /usr/sbin/sshd)"
"$SSHD_BIN" -t
systemctl reload ssh 2>/dev/null || systemctl reload sshd 2>/dev/null || service ssh reload 2>/dev/null || service sshd reload 2>/dev/null || true`;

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

  return `#!/bin/sh
# Blossom SSH onboarding bootstrap for draft ${options.draftId}.
# Run as root on the target host:
#   curl -fsSL ${baseUrl}/api/ssh/onboarding/install/${options.setupToken}.sh | sh
set -eu

BLOSSOM_URL=${singleQuote(baseUrl)}
SETUP_TOKEN=${singleQuote(options.setupToken)}
BLOSSOM_PRINCIPAL=${singleQuote(principal)}

if [ "$(id -u)" -ne 0 ]; then
  echo "run this script as root" >&2
  exit 1
fi

HOST_KEYS_TMP=""
SUDOERS_TMP=""
cleanup() {
  rm -f "$HOST_KEYS_TMP" "$SUDOERS_TMP"
}
trap cleanup EXIT

LOGIN_SHELL=/bin/bash
[ -x "$LOGIN_SHELL" ] || LOGIN_SHELL=/bin/sh
if ! id -u blossom-ops >/dev/null 2>&1; then
  if command -v useradd >/dev/null 2>&1; then
    useradd --system --create-home --shell "$LOGIN_SHELL" blossom-ops
  else
    adduser -S -D -h /home/blossom-ops -s "$LOGIN_SHELL" blossom-ops
  fi
fi
usermod -aG systemd-journal blossom-ops 2>/dev/null || true
usermod -aG adm blossom-ops 2>/dev/null || true
install -d -m 0755 /run/sshd

${authBlock}

${sudoers}

HOST_KEYS_TMP="$(mktemp)"
{
  printf '{"hostKeys":['
  first=1
  for path in /etc/ssh/ssh_host_*_key.pub; do
    [ -f "$path" ] || continue
    line=$(tr -d '\\r\\n' < "$path" | sed 's/^[[:space:]]*//;s/[[:space:]]*$//')
    [ -n "$line" ] || continue
    escaped=$(printf '%s' "$line" | sed 's/\\\\/\\\\\\\\/g; s/"/\\\\"/g')
    if [ "$first" -eq 1 ]; then
      first=0
    else
      printf ','
    fi
    printf '"%s"' "$escaped"
  done
  printf ']}'
} > "$HOST_KEYS_TMP"
if [ "$first" -eq 1 ]; then
  echo "no SSH host public keys found under /etc/ssh/ssh_host_*_key.pub" >&2
  exit 1
fi

curl -fsS --retry 3 -X POST "$BLOSSOM_URL/api/ssh/onboarding/host-keys" \\
  -H "Authorization: Bearer $SETUP_TOKEN" \\
  -H "Content-Type: application/json" \\
  --data-binary @"$HOST_KEYS_TMP"

echo "Host keys uploaded. Return to Blossom and verify the connection."
`;
}
