import type { SshPrivilegeProfile } from "@blossom/contracts/ssh";

/**
 * Renders the onboarding bootstrap script served at
 * `GET /api/ssh/onboarding/install/<token>.sh`. The app never executes it.
 * The script is POSIX `sh` with no Python dependency: it idempotently appends
 * the static public key (or installs CA trust) for the target user and uploads
 * the host public keys with the one-time setup token.
 *
 * When `username` is `"root"`, the script writes directly to `/root/.ssh` and
 * never creates a secondary user or sudoers file.
 */

export const SSH_ONBOARDING_TOKEN_PATTERN = /^onb_[A-Za-z0-9_-]{32}$/;
const POSIX_USERNAME_PATTERN = /^[a-z_][a-z0-9_-]{0,31}\$?$/;

export interface SshBootstrapScriptOptions {
  draftId: string;
  setupToken: string;
  controlPlaneUrl: string;
  username?: string;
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
  const username = options.username ?? "root";
  if (!POSIX_USERNAME_PATTERN.test(username)) {
    throw new Error("Invalid POSIX SSH username");
  }
  const isRoot = username === "root";
  const principal = `blossom:${options.draftId}`;
  const baseUrl = options.controlPlaneUrl.replace(/\/+$/, "");
  const caKeys =
    options.caPublicKeys.length > 0
      ? options.caPublicKeys
      : ["# no active CA key; generate one in Blossom first"];

  const userSetupBlock = isRoot
    ? `TARGET_HOME="$(getent passwd root 2>/dev/null | cut -d: -f6 || true)"
[ -n "$TARGET_HOME" ] || TARGET_HOME=/root
TARGET_GROUP="$(id -gn root 2>/dev/null || echo root)"`
    : `LOGIN_SHELL=/bin/bash
[ -x "$LOGIN_SHELL" ] || LOGIN_SHELL=/bin/sh
if ! id -u ${singleQuote(username)} >/dev/null 2>&1; then
  if command -v useradd >/dev/null 2>&1; then
    useradd --system --create-home --shell "$LOGIN_SHELL" ${singleQuote(username)}
  else
    adduser -S -D -h ${singleQuote(`/home/${username}`)} -s "$LOGIN_SHELL" ${singleQuote(username)}
  fi
fi
usermod -aG systemd-journal ${singleQuote(username)} 2>/dev/null || true
usermod -aG adm ${singleQuote(username)} 2>/dev/null || true
TARGET_HOME="$(getent passwd ${singleQuote(username)} 2>/dev/null | cut -d: -f6 || true)"
[ -n "$TARGET_HOME" ] || TARGET_HOME=${singleQuote(`/home/${username}`)}
TARGET_GROUP="$(id -gn ${singleQuote(username)} 2>/dev/null || echo ${singleQuote(username)})"`;

  const authBlock = options.staticPublicKey
    ? `install -d -m 0700 -o ${singleQuote(username)} -g "$TARGET_GROUP" "$TARGET_HOME/.ssh"
touch "$TARGET_HOME/.ssh/authorized_keys"
BLOSSOM_KEY_TMP="$(mktemp)"
cat > "$BLOSSOM_KEY_TMP" <<'BLOSSOM_STATIC_KEY'
${options.staticPublicKey}
BLOSSOM_STATIC_KEY
while IFS= read -r key_line || [ -n "$key_line" ]; do
  [ -n "$key_line" ] || continue
  if ! grep -qxF "$key_line" "$TARGET_HOME/.ssh/authorized_keys" 2>/dev/null; then
    printf '%s\\n' "$key_line" >> "$TARGET_HOME/.ssh/authorized_keys"
  fi
done < "$BLOSSOM_KEY_TMP"
rm -f "$BLOSSOM_KEY_TMP"
chown ${singleQuote(username)}:"$TARGET_GROUP" "$TARGET_HOME/.ssh/authorized_keys"
chmod 0600 "$TARGET_HOME/.ssh/authorized_keys"`
    : `install -d -m 0755 /etc/ssh/blossom /etc/ssh/sshd_config.d
cat > /etc/ssh/blossom/trusted_user_ca_keys <<'BLOSSOM_CA_KEYS'
${caKeys.join("\n")}
BLOSSOM_CA_KEYS
chmod 0644 /etc/ssh/blossom/trusted_user_ca_keys
cat > /etc/ssh/blossom/authorized_principals_${username} <<'BLOSSOM_PRINCIPALS'
${principal}
BLOSSOM_PRINCIPALS
chmod 0644 /etc/ssh/blossom/authorized_principals_${username}
cat > /etc/ssh/sshd_config.d/10-blossom-ssh.conf <<'BLOSSOM_SSHD'
TrustedUserCAKeys /etc/ssh/blossom/trusted_user_ca_keys
AuthorizedPrincipalsFile /etc/ssh/blossom/authorized_principals_%u
BLOSSOM_SSHD
chmod 0644 /etc/ssh/sshd_config.d/10-blossom-ssh.conf
SSHD_BIN="$(command -v sshd || echo /usr/sbin/sshd)"
"$SSHD_BIN" -t
systemctl reload ssh 2>/dev/null || systemctl reload sshd 2>/dev/null || service ssh reload 2>/dev/null || service sshd reload 2>/dev/null || true`;

  const sudoersBlock = isRoot
    ? `# Root login needs no sudoers rule.`
    : options.privilegeProfile === "full_sudo"
      ? `SUDOERS_TMP="$(mktemp)"
cat > "$SUDOERS_TMP" <<'BLOSSOM_SUDOERS'
${username} ALL=(ALL) NOPASSWD: ALL
BLOSSOM_SUDOERS
visudo -cf "$SUDOERS_TMP"
install -m 0440 -o root -g root "$SUDOERS_TMP" /etc/sudoers.d/90-blossom-${username}
rm -f "$SUDOERS_TMP"`
      : `SUDOERS_TMP="$(mktemp)"
cat > "$SUDOERS_TMP" <<'BLOSSOM_SUDOERS'
${username} ALL=(root) NOPASSWD: /usr/sbin/sshd -T
BLOSSOM_SUDOERS
visudo -cf "$SUDOERS_TMP"
install -m 0440 -o root -g root "$SUDOERS_TMP" /etc/sudoers.d/90-blossom-${username}
rm -f "$SUDOERS_TMP"`;

  const rootSshdHint = isRoot
    ? `SSHD_BIN="$(command -v sshd || echo /usr/sbin/sshd)"
if [ -x "$SSHD_BIN" ] && "$SSHD_BIN" -T 2>/dev/null | grep -qi '^permitrootlogin no$'; then
  echo "WARNING: sshd currently sets PermitRootLogin no; update it to prohibit-password or yes before verifying." >&2
fi`
    : "";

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
BLOSSOM_KEY_TMP=""
cleanup() {
  rm -f "$HOST_KEYS_TMP" "$SUDOERS_TMP" "$BLOSSOM_KEY_TMP"
}
trap cleanup EXIT

${userSetupBlock}
install -d -m 0755 /run/sshd

${authBlock}

${sudoersBlock}
${rootSshdHint}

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
