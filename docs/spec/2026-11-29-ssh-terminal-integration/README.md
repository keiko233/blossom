# Blossom SSH & Terminal Integration Architecture Design (v4.1 · Cross-Reviewed Final)

> **Status**: Finalized after two rounds of adversarial cross-review between Gemini 4 Neon and Claude Opus 5.5, aligned with `origin/main` (`dd7d3f3` — root Cargo workspace refactor under `crates/`), and incorporating all 4 user product decisions:
> 1. **Dual-Engine Delivery (B first, then A)**: Deliver `GatewaySshEngine` first in Phase 1a (universal support across Cloudflare Workers, Vercel, and Node), followed immediately by built-in `NodeSshEngine` in Phase 1b (zero-extra-component self-hosted Docker/Node).
> 2. **Single Unified Binary**: No separate program — all functionality lives in the single `server-agent` binary (`crates/server-agent`), enforced via mutually exclusive subcommands and compile-time Cargo crate isolation.
> 3. **Zero-Remote-Relay Browser Connection**: Offer `browser_direct` alongside control-plane/gateway and jump-host modes so operators choose the connection path that fits their network and trust model.
> 4. **Login-User-Only SFTP**: SFTP executes strictly as the SSH login user (no `sudo sftp-server` privilege escalation).

---

## 0. Supersedes & Invariant Updates (A4 / PR 7)

Implementing Phase 1 must update `AGENTS.md` §5, `docs/development/architecture.md`, and the roadmap status of PR 7 in the same PR:

1. **Supersedes Decision A4 & Roadmap PR 7 (Ephemeral Web SSH)**:
   - `docs/spec/2026-11-18-agent-ws-release-ops-redesign/investigation-report.md` (Decision A4) previously prohibited persisting any SSH credentials in PostgreSQL.
   - **Rationale**: Structured host operations (security baseline audit, firewall management, SSH-backed live telemetry, one-click Agent installation, and SFTP) require non-interactive credentials.
   - **New boundary**: Persist only **encrypted SSH CA signing keys and per-server/shared SSH private keys** (AES-256-GCM envelope encryption via `SSH_CREDENTIAL_MASTER_KEY`). **Ephemeral bootstrap passwords remain strictly non-persistent** (never written to PostgreSQL, logs, DTOs, or `admin_audit_log`).
2. **Establishes a Third Principal (`Gateway`)**:
   - Extends the current two-principal model (Admin server functions vs. per-server Agent oRPC/WS) with a dedicated third principal (`Gateway`), carrying its own credential table, single-use signed session tickets, and 30-second periodic authority revalidation (see §2.2).
3. **Registers the SSH Outbound Surface**:
   - Updates `docs/development/architecture.md` Security Boundaries (which currently states that rule-set import is the only admin operation making outbound requests) to document the SSH engine outbound surface and its single-DNS resolution, CIDR allowlist, and `SSH-2.0-` banner invariants.

---

## 1. Single-Binary Workspace Architecture (`crates/*` + `crates/server-agent`)

On `origin/main` (`dd7d3f3`), Rust code lives in the root Cargo workspace (`Cargo.toml`, edition 2024) as focused `blossom-*` library crates with flat `src/` layouts (per `.agents/skills/google-rust-style/SKILL.md`), composed into the single `crates/server-agent` binary (`cargo` commands run from the repo root; Docker/OpenAPI/script assets remain in `server-agent/`).

This workspace structure enables **compile-time dependency graph isolation** inside a single `server-agent` binary:

```text
Cargo workspace (root Cargo.toml)
├── crates/blossom-ssh-gateway   # NEW: Rust SSH Gateway engine (russh / russh-sftp, remote signing,
│                                #      CA cert auth, ticket/Origin/30s recheck, anti-SSRF dialer).
│                                #      Zero dependency on blossom-process/config/metering/oauth/service/ws-v2.
├── crates/blossom-local-bridge  # NEW: Loopback-only (127.0.0.1 / ::1) bridge for browser_direct
│                                #      (Host/Origin checks, pinned control-plane pubkey ticket guard,
│                                #      port allowlist, SSH-2.0- banner check). Zero proxy/gateway deps.
├── crates/blossom-ssh-tunnel    # NEW: Opt-in ssh-tunnel-v1 data-plane client for jump_agent
│                                #      (dedicated binary /api/agent/tunnel/ws, credit flow control,
│                                #      anti-SSRF + SSH-2.0- check).
├── crates/blossom-*             # Existing 13 crates (acme, api-client, config, logs, metering,
│                                #      oauth, probe, process, pty, service, telemetry, ws-core, ws-v2)
└── crates/server-agent          # Single binary composition root (main.rs / cli.rs)
    ├── (default / run)          # Proxy agent mode (AGENT_*)
    ├── enroll                   # One-shot OAuth enrollment CLI
    ├── service                  # Native systemd service helper (blossom-service)
    ├── gateway                  # SSH Gateway mode (GATEWAY_*)
    └── local-bridge             # Admin workstation local bridge (LOCAL_BRIDGE_*)
```

### 1.1 Hard Isolation Invariants

- **Mutually Exclusive Config Namespaces**: `run` reads only `AGENT_*`, `gateway` reads only `GATEWAY_*`, and `local-bridge` reads only `LOCAL_BRIDGE_*`. Startup **fails closed** if flags or env vars from multiple modes are mixed.
- **Zero Shared Runtime State & Same-Host Isolation**: `gateway` and `local-bridge` never launch `sing-box`, never load proxy configs, and never touch `blossom-oauth` credentials. When an agent and a gateway share a Linux host, they must run under separate system users (`blossom-agent` vs. `blossom-gateway`), separate state directories, and systemd sandboxing (`ProtectHome`, `ReadWritePaths`); `gateway` refuses to start if an agent credentials file is readable by its UID.
- **Explicit Self-Update Isolation**: `gateway` and `local-bridge` do **not** wire in `blossom-process::update` (no agent-channel self-update; upgraded via container image or standard release artifacts).
- **Redaction Reuse**: All three new crates reuse `blossom-logs` secret redaction (`SecretScope`) and `blossom-ws-core` (`SensitiveHeader` / `tokio-tungstenite`).
- **Cross-Platform Release Builds (Replaces Separate `npx` Relay)**: Extend `.github/workflows/server-agent-release.yml` to build `server-agent-darwin-arm64`, `server-agent-darwin-amd64`, and `server-agent-windows-amd64` alongside existing static musl Linux builds (`server-agent-linux-amd64`, `server-agent-linux-arm64`). This eliminates any need for a separate `npx @blossom/ssh-relay` package (preserving the single-binary constraint and avoiding unpinned `npx` supply-chain risk).

---

## 2. Zero-Key-Exposure Auth Model & Dual-Engine Architecture

### 2.1 Internal SSH CA (Primary) + Remote Signing (Static-Key Fallback)

**Core invariant: No long-term private key (neither CA key nor per-server static key) ever leaves the Control Plane.**

1. **Internal SSH CA (Delivered in Phase 1a)**:
   - **Storage & Rotation**: Stored in `ssh_ca_key`, AES-256-GCM envelope-encrypted with `SSH_CREDENTIAL_MASTER_KEY` (`kid` + `version`, AAD bound to `ssh_ca_key.id + version`). Never exposed in DTOs, MCP, or plaintext backups. Rotation uses overlapping `TrustedUserCAKeys` (active + previous CA public key) plus `RevokedKeys` / KRL support.
   - **Signing Guard**: The control-plane signer issues short-lived (≤ 5 min) Ed25519 user certificates **only** for sessions initiated by the control plane and bound to a single-use session ticket + `serverId`:
     - `principals = ["blossom:<serverId>"]` (bootstrap script installs `AuthorizedPrincipalsFile` mapping `blossom:<serverId>` → `blossom-ops`).
     - `KeyID = "admin:<userId>:<sessionId>"` (gives per-admin accountability in target `/var/log/auth.log`).
     - Mandatory extensions/critical options: `no-agent-forwarding`, `no-port-forwarding` (relaxed only for `jump_ssh`), and `source-address=<gateway egress IP>` in Gateway mode.
2. **Remote Signing for Static-Key Hosts (No PEM Sent to Gateway)**:
   - For hosts not yet enrolled in the SSH CA, **never transmit decrypted static private key PEMs to `server-agent gateway`**.
   - Instead, `blossom-ssh-gateway` uses a custom `russh` signer that forwards the SSH `userauth` signature payload (bound to the SSH session ID) to the Control Plane; the Control Plane verifies the active session ticket, signs using Ed25519 (`node:crypto` / WebCrypto on Workers), and returns **only the signature**. `NodeSshEngine` follows the same signing boundary.

### 2.2 Third Principal (`Gateway`) Authentication & Revocation Contract

- **Gateway ↔ Control Plane**: Registered in `ssh_gateway` with a dedicated hashed bearer token or mTLS (never reuses `server.agentTokenHash` or the `/api/agent/*` oRPC router). Handles cert signing, remote signing, job dispatch, and authority checks.
- **Browser ↔ Gateway Single-Use Tickets**:
  - Signed by the Control Plane with `aud = gatewayId`, short `exp`, single-use `jti` (tracked in Gateway memory until expiry), and bound to `serverId`, channel kind (`pty` | `sftp` | `exec`), `adminUserId`, and `authSessionId`.
  - Sent by the browser in the **WebSocket first control frame** — **never in URL query parameters** (prevents proxy/server log leakage).
- **Origin & 30-Second Periodic Authority Recheck**:
  - Gateway WSS endpoints enforce an exact `Origin` allowlist.
  - Every **30 seconds**, Gateway revalidates `authSessionId`, admin role, step-up validity, and `server_ssh_profile.sshEnabled` with the Control Plane; any failure or 10-second timeout immediately terminates the session with `authorization_revoked`.

### 2.3 Low-Level `SshEngine` Interface & Build-Time Runtime Selection

All business logic (security audit parsing, firewall adapters, installer rendering, `sshd` hardening orchestration) stays in runtime-agnostic TypeScript on the Control Plane. `SshEngine` exposes only 5 low-level primitives:
`openSession(pinnedHostKeys)`, `exec(cmd, { stdin, timeout })`, `openPty(cols, rows)`, `openSftp()`, and `directTcpip(targetHost, targetPort)`.

| Engine | Phase | Target Runtimes | Implementation & Notes |
|---|---|---|---|
| **`GatewaySshEngine` (Option B — First)** | **Phase 1a** | Cloudflare Workers, Vercel, Node | Talks to `server-agent gateway` (`crates/blossom-ssh-gateway`). Browser PTY and SFTP streams connect directly to Gateway with a first-frame ticket, bypassing Vercel's 4.5 MB body limit and `maxDuration`, and providing a static egress IP. |
| **`NodeSshEngine` (Option A — Second)** | **Phase 1b** | Node / Docker self-hosted | In-process `ssh2` (pure-JS fallback under `node:26-alpine` / pnpm 12; CI adds a `build:node` SSH smoke test). Isolated via **Vite target aliasing** in `app/vite.config.ts` (same pattern as `@/lib/database-connection` — **never** branched via informational `detectRuntime()` in `app/src/lib/runtime-info.ts`). |

Selection order: if `SSH_GATEWAY_URL` is configured → `GatewaySshEngine`; else on `DEPLOY_TARGET=node` → `NodeSshEngine`; else (Cloudflare/Vercel without Gateway) → server-side direct SSH reports `serverSshSupported = false` honestly, while `browser_direct` remains available.

---

## 3. Connection Modes & Zero-Remote-Relay Browser Access (Requirement 2)

> **Browser Platform Reality**: Standard web browsers prohibit raw TCP sockets (`tcp://host:22`) from web pages. To give operators full choice including a **zero-remote-relay** path, all 4 modes are presented side by side:

| Mode | Enum | Data Path | Key & Security Model | Best Fit |
|---|---|---|---|---|
| **1. Browser Direct (Zero Remote Relay)** | `browser_direct` | `Browser (WASM SSH) ↔ 127.0.0.1 server-agent local-bridge ↔ Target:22` | Browser generates an ephemeral **non-extractable** (`extractable: false`) WebCrypto Ed25519 keypair; Control Plane signs a 5-min CA cert for that public key. **No DB `ssh_key` is ever sent to the browser.** WASM enforces Control-Plane-supplied `pinnedHostKeys`. | Admin-LAN / VPN-only hosts, zero cloud/control-plane relay. **Tradeoff**: Control Plane audits session issuance (cert/ticket sign), but cannot perform 30s mid-session revocation. |
| **2. Control-Plane / Gateway Direct** | `direct` | `Browser (WS) ↔ Blossom (server-agent gateway or NodeSshEngine) ↔ Target:22` | SSH CA short-lived cert or remote signing; full 30s revalidation & background ops. | Zero local install, works from any browser/device. |
| **3. Jump via Existing Agent** | `jump_agent` | Control Plane sends `tunnel.request` over WS v2 → Jump Agent opens **dedicated binary WS `/api/agent/tunnel/ws`** ↔ `Target:22` | **Separate data plane** + lossless credit-based flow control (256 KiB window, 16–32 KiB frames; never drops frames or kills on backpressure). Jump Agent relays opaque ciphertext only and never sees keys. Unavailable on Vercel without Gateway. | NAT / private-VPC hosts reachable only from an enrolled proxy server. |
| **4. Jump via Existing SSH Host** | `jump_ssh` | `SshEngine ↔ Jump Server (SSH direct-tcpip) ↔ Target:22` | Standard `ProxyJump`, hard max **1 hop**, single-statement conditional UPDATE cycle guard (`neon-http`-safe). | Existing SSH bastion without `server-agent`. |

*(Target-hosted raw SSH-over-WSS is deferred to a future experimental phase because standard Caddy/Nginx/cloudflared do not expose raw SSH-over-WS natively without extra target-side bridge daemons.)*

### 3.1 `local-bridge` Security Model (`crates/blossom-local-bridge`)

- Binds strictly to `127.0.0.1` / `::1`; enforces `Host ∈ {127.0.0.1:<port>, localhost:<port>}` (blocks DNS rebinding).
- Enforces exact `Origin` match for the configured Blossom URL + per-launch random local secret.
- **Control-Plane-Signed Target Ticket (Mandatory)**: Pins the Control Plane's public key at launch and refuses to dial any target unless accompanied by a short-lived, single-use signed ticket (`targetIp`, `targetPort`, `exp`, `jti`), preventing XSS-to-LAN pivoting.
- Enforces port allowlist (default `22`) and `SSH-2.0-` first-packet banner validation.
- **Browser Compatibility Notes**: UI surfaces Chrome's Local Network Access prompt and Safari's blocking of `ws://localhost` from HTTPS pages (recommending Chrome/Firefox/Edge or a local HTTPS cert for Safari).

### 3.2 Server-Side & `jump_agent` Anti-SSRF Guardrails

- **Single DNS Resolution + IP-Literal Dialing**: Resolve once, verify every returned IP, then dial the IP literal (prevents DNS rebinding TOCTOU). Block `0.0.0.0/8`, `::`, `127.0.0.0/8`, `::1`, IPv4-mapped `::ffff:127.0.0.0/104`, NAT64 `64:ff9b::/96`, link-local/metadata `169.254.0.0/16` & `fe80::/10`, `fc00::/7`, and decimal/octal IP obfuscation.
- **CIDR Allowlist (Not a Broad Boolean)**: Allow private/Tailscale (`100.64.0.0/10`) targets only via explicit `SSH_ALLOW_TARGET_CIDRS`, automatically excluding Control Plane DB/Redis endpoints. Normalize connection errors to enum codes — **never echo raw remote banners**.
- **`jump_agent` Restrictions**: Opt-in only (`AGENT_SSH_JUMP_ENABLED=true` advertises `ssh-tunnel-v1`); target must be a registered server's SSH endpoint; enforces port allowlist + `SSH-2.0-` first-packet check; on Cloudflare, `/api/agent/tunnel/ws` routes to an independent `tunnelId`-keyed Durable Object (does not prevent `AgentSessionDO` hibernation); multi-instance Nitro never relays tunnel data through lossy Redis pub/sub.

---

## 4. Onboarding Flow, Honest Privilege Tiers & Out-of-Band Host Keys (Requirements 1 & 4)

- **Dual-Track `/admin/servers/new`**: Top-level choice between **Agent-only Onboarding** (existing flow) and **Full SSH Server Onboarding** (4-step wizard), matching the admin scope-card and mobile-responsive workspace layout (`docs/development/ui-design.md`).
- **Draft Isolation (`ssh_onboarding_session`)**: Wizard state lives in a TTL-backed temporary table with GC — **no `server` row is created until Step 3 connectivity verification succeeds** (preserving Blossom's zero-half-configured-server invariant).
- **Explicit SSH Host**: Does not blindly inherit `server.address` (which often points to a CDN/Cloudflare proxy domain); requires explicit confirmation.
- **Honest Privilege Tiers (No Sudoers Security Theater)**:
  - **Tier 1 — Read-Only (`read_only`)**: No sudo. Creates `blossom-ops`, installs CA trust (`TrustedUserCAKeys` + `AuthorizedPrincipalsFile`) or public key, adds user to `systemd-journal` / `adm` groups (sudo-free `journalctl` + `/proc` telemetry), optional exact-argument `sshd -T -C ...` (no wildcards).
  - **Tier 2 — Full Host Admin (`full_sudo`)**: `NOPASSWD: ALL`, explicitly labeled root-equivalent and gated behind **5-minute Step-up re-authentication** on the Control Plane. Bootstrap script validates sudoers via **`visudo -cf`** before `install -m 0440 -o root`.
  - **Optional Ephemeral Password Bootstrap**: Password travels **only** in the SSH WebSocket first control frame (never an `adminAudit`-wrapped server function), is sent only **after** host-key verification, and fails cleanly to manual-script fallback on forced password change or `keyboard-interactive`.
- **Zero-TOFU Out-of-Band Host-Key Pinning**:
  1. **Preferred**: Bootstrap script uploads `/etc/ssh/ssh_host_*_key.pub` using a one-time setup token (hashed `egr_`-style grant).
  2. **Dual-Mode Cross-Check**: Enrolled `server-agent` reports host public keys in `hello` / `agent.status`.
  3. **Manual Fallback**: Admin pastes the SHA-256 fingerprint printed by the bootstrap script.
  - Pins **all host-key algorithms** and restricts SSH negotiation (`serverHostKey`) to pinned algorithms; any mismatch hard-blocks the connection with a MITM alert.

---

## 5. Dead-Man's Switch Hardening, 1-Click Agent Install & Expanded Capabilities (Requirements 3, 4 & 5)

### 5.1 Remote Self-Contained Dead-Man's Switch ("Arm First, Apply Runtime, Verify, Disarm")

All high-risk mutations (`sshd` hardening, firewall writes) run via **Job tracking (`server_ssh_job` + WS/SSE progress) + per-server lease lock (`server_operation_lock`, single-statement conditional UPDATE for `neon-http`) + remote rollback timer**:
1. **Arm**: Run `systemd-run --on-active=90s --unit=blossom-rollback-<opId> <restore cmd>` and confirm the timer is `active` (hosts without `systemd` disable 1-click writes and offer read-only + copyable commands).
2. **Apply Runtime-Only**:
   - `sshd`: Write `/etc/ssh/sshd_config.d/00-blossom-hardening.conf` (`00-` wins over `50-cloud-init.conf` under first-match-wins; verify no conflicting directives precede `Include`) → `sshd -t` → reload (handling `ssh.socket` socket activation on Ubuntu 22.10+/24.04).
   - Firewall: Mutate runtime only (do not persist yet); for `nftables`, manage **only Blossom's dedicated `table inet blossom`** (rollback flushes only that table — never run full `iptables-restore` that clobbers Docker/fail2ban/kube-proxy).
3. **Verify Effective State on a Fresh Connection**: Open a new SSH session and for `sshd`, run `sshd -T -C user=...,addr=...` asserting **effective values equal desired values** (before disabling password auth, also list other users' `authorized_keys` and recent `Accepted password for` logs).
4. **Commit & Disarm**: Only on verified success, persist rules and stop `blossom-rollback-<opId>.timer`. If the Control Plane crashes or disconnects at any point, the host rolls back automatically after 90 seconds.

### 5.2 One-Click Native Host Agent Install (Requirement 3)

- Requires populating/enabling the approved release catalog in `app/src/lib/agent-installer-release.ts` (`amd64`/`arm64` SHA-256 verification; explicit unsupported error for `armv7`/`386`/`riscv`).
- Issues a 15-minute TTL enrollment grant just-in-time and streams the rendered installer script over SSH exec **`stdin`** to `sudo sh -s -- --host` (grant never hits `/tmp`, `ps aux`, or shell history; existing agent triggers `mode: "replace"` + `confirmReplace`).
- Upon WS v2 `hello`, the server upgrades to Dual-Mode; future privileged closed-verb operations can migrate into the existing root `blossom-service-control` helper (`crates/blossom-service`), leaving SSH as an on-demand & out-of-band recovery channel.
- Optional Warp-Oz-like terminal enhancements: toolbar quick actions (`sing-box` status, `journalctl` tail, jump to SFTP) + opt-in session-scoped Shell Integration (never mutates `.bashrc`/`.zshrc`; OSC 7/133 treated as hints only; **OSC 52 clipboard writes disabled by default**).

### 5.3 SSH Variants of WS Features & Host Operations (Requirement 5)

- **Live Telemetry**: Reuses `/api/admin/servers/$id/metrics/ws` with a new **`networkScope: "ssh-host"`** and separate `scopeKey` (never mixed with Agent `"agent"` scope; never writes 60s DB history). Uses a **single persistent streaming exec loop** over a ref-counted per-server SSH connection pool (respecting `MaxSessions 10`).
- **Interactive Terminal**: Reuses `XtermTerminal` + 30s authority revalidation; requires **5-minute Step-up re-authentication**, rejects `session.impersonatedBy !== null`, and never records terminal bytes (metadata-only audit).
- **Logs**: Streams `journalctl --no-pager -o json` (sudo-free via `systemd-journal` group) into the existing Logs workspace.
- **SFTP File Manager**: **Strictly login-user permissions (no `sudo sftp-server`)**; streaming upload/download (browser → Gateway directly on serverless to bypass Vercel's 4.5 MB limit); untrusted output defenses (`text/plain`-only preview to prevent same-origin XSS, `X-Content-Type-Options: nosniff` + `CSP: sandbox` + RFC 5987 filenames on download); explicit warning/validation when editing `~/.ssh/authorized_keys`.
- **Firewall Management**: Auto-detects `ufw` / `firewalld` / `nftables` / `iptables`; Phase 5 enables writes for **`ufw` and `nftables` (Blossom-owned table)** and read-only for `firewalld`/`iptables`. One-click port sync covers **TCP + UDP** (`hysteria2`/`tuic`), `port_forward.listenPort`, managed networking peer inbounds, ACME `http-01` (default 80), and IPv4/IPv6, with UI warnings for cloud security groups and publish-gate invisibility.

---

## 6. Database Schema Summary (`app/src/db/ssh-schema.ts`)

Exported from `app/src/db/schema.ts`:
- **`ssh_ca_key`**: Internal SSH CA keypair (AES-256-GCM + `kid`/`version`, overlapping rotation & KRL).
- **`ssh_gateway`**: Registered Gateway instances, independent hashed credentials, egress IP, health.
- **`ssh_key`**: Per-server / shared static keys (AAD bound to `ssh_key.id + version`; dedicated `SshKeyDTO` never selects ciphertext).
- **`server_ssh_profile`** (1:1 `server.id`, `onDelete: "cascade"`): `sshEnabled`, `host` (`NOT NULL`), `port`, `username`, `authStrategy` (`ca` | `static_key`), `sshKeyId` (`onDelete: "restrict"`), `privilegeProfile` (`read_only` | `full_sudo`), `connectionMode` (`browser_direct` | `direct` | `jump_agent` | `jump_ssh`), `jumpServerId` (`onDelete: "restrict"` + `CHECK (connection_mode NOT IN ('jump_agent', 'jump_ssh') OR jump_server_id IS NOT NULL)`), `pinnedHostKeys` (jsonb), `detectedOs/Arch/Firewall`, `securityAuditSnapshot` (separate query, excluded from `ServerDTO`/MCP).
- **`ssh_onboarding_session`** (TTL + GC), **`server_operation_lock`**, **`server_ssh_job`**.
- **Existing Codebase Integration**: Add `agent_absent` to `server-live-state.ts`; gate/warn on agent-less servers in node creation, topology, port forwards, and ACME issuer selection; update `deleteServerRecord` to reject deleting a server referenced as a jump host, clean up in `neon-http`-safe idempotent order, and support key rotation + optional remote offboarding cleanup.

---

## 7. Phased Rollout Plan

- **Phase 0 (Validation Spike)**: Prototype `russh` SSH CA + remote signing in `crates/blossom-ssh-gateway`; verify `systemd-run` dead-man's switch & `00-blossom-hardening.conf` on Ubuntu 24.04 (`ssh.socket`), Debian 12, and RHEL 9; update `AGENTS.md` §5 and `docs/development/architecture.md`.
- **Phase 1a (Option B First — SSH CA + `server-agent gateway` + Wizard & Terminal)**:
  - DB schema, envelope crypto (`kid`), redaction/audit, Step-up auth, Gateway third-principal tickets & 30s recheck.
  - `crates/blossom-ssh-gateway` wired into `crates/server-agent gateway` + `GatewaySshEngine`.
  - Dual-track `/admin/servers/new` wizard (out-of-band host-key pinning, honest privilege tiers, `visudo -cf`, read-only audit), SSH PTY terminal, key rotation & offboarding.
- **Phase 1b (Option A + Zero-Remote-Relay Browser Direct)**:
  - `NodeSshEngine` (Vite build-target alias + `build:node` CI smoke test).
  - `crates/blossom-local-bridge` wired into `crates/server-agent local-bridge` + macOS/Windows release targets in `server-agent-release.yml` + Browser WASM SSH (non-extractable WebCrypto key + 5-min CA cert + `pinnedHostKeys`).
- **Phase 2 (1-Click Agent Install + Dead-Man's Switch Hardening)**:
  - Approved release manifest catalog + SSH `stdin` grant delivery + streaming job progress + WS v2 `hello` closure.
  - `00-blossom-hardening.conf` + `systemd-run` rollback + `sshd -T` effective verification.
- **Phase 3 (Jump Routing: `jump_agent` + `jump_ssh`)**:
  - `crates/blossom-ssh-tunnel` (`ssh-tunnel-v1`, dedicated binary `/api/agent/tunnel/ws`, credit flow control, `SSH-2.0-` banner + SSRF guard) + 1-hop `jump_ssh`.
- **Phase 4 (SSH Variants of WS Features)**:
  - Streaming single-channel `/proc` sampler (`networkScope: "ssh-host"`, pooled connections) on `metrics/ws` + `journalctl` JSON streaming in Logs.
- **Phase 5 (Host Operations: SFTP + Firewall)**:
  - Login-user-only streaming SFTP panel (untrusted-output headers, Gateway direct upload/download on serverless).
  - Firewall management (`ufw` + Blossom `table inet blossom` writes, `firewalld`/`iptables` read-only, `systemd-run` rollback, TCP+UDP/forwarding/peer/ACME port sync).
