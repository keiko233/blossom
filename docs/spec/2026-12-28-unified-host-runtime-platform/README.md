# Blossom Unified Host & Extensible Network Runtime Platform Specification

> **Status**: Active Implementation Contract (2026-12-28)
> **Branch**: `feat/unified-host-runtime-platform`
> **Builds on**: `2026-11-25-flexible-singbox-relay-routing`, `2026-11-26-desktop-ui-overhaul`, `2026-12-16-self-hosted-ssh-hub-ansible`

## 1. Vision & Architectural Goals

Blossom unifies three traditionally separate operational domains into a single self-hosted Node.js + PostgreSQL + Rust + Ansible control plane:

1. **First-Class Host Operations Workstation**: Manage any Linux VPS over SSH (`static_key` or OpenSSH CA) with Host Groups, Tags, automatically collected `osFacts`, WebSSH PTY, SFTP, host-wide Port Governance (`listener_claim`), Firewall inspection/sync, and isolated Ansible playbooks (`ansible-worker`) — whether or not proxy software runs on the host.
2. **Integrated `sing-box` Control Plane**: Declarative multi-protocol subscriber nodes (including VLESS `xtls-rprx-vision` flow and one-click X25519 Reality / Shadowsocks-2022 credential generation), receiver-first multi-protocol peer links, L4 port forwards, curated `.srs` rule-set routing, Publish-Gate-protected Clash & `sing-box` subscriptions, restart-safe per-user metering, host NIC traffic quotas, and redacted compiled JSON inspection.
3. **Pluggable Host Workload & Tunnel Engine Architecture (`host_workload` + GOST v3)**: Generalize hosts from a binary `proxyEnabled` flag to an extensible **Host Workload Registry** supporting `sing-box`, **`gost-v3`** (encrypted single-hop and multi-hop relay chains across TCP/UDP/WSS/MWSS/TLS/MTLS/QUIC/KCP/gRPC/H2), and future host runtimes (`wireguard`, `tailscale`, `frp`, `caddy`), sharing host-wide port reservation, TLS certificates, firewall synchronization, topology visualization, and Publish-Gate-safe subscription endpoint projection.

```mermaid
flowchart LR
  subgraph ControlPlane["Blossom Control Plane (Node.js + PostgreSQL + pg-boss)"]
    HostHub["Host Hub (SSH, OS Facts, Groups, Tags)"]
    PortGov["Unified Port Registry (listener_claim)"]
    Workloads["Workload Registry (host_workload)"]
    SingBoxCP["sing-box Compiler & Rollout Engine"]
    GostCP["GOST v3 Chain Compiler"]
    SubGate["Publish Gate & Subscription Exporter"]
    AnsibleQ["pg-boss Automation Queue"]
  end

  subgraph EdgeHostA["Entry / Transit Host (SSH-only or Agent)"]
    GostEntry["blossom-gost.service (Entry Listener + Chain)"]
    SbTransit["server-agent + sing-box (Optional)"]
  end

  subgraph EdgeHostB["Exit Proxy Host"]
    GostExit["blossom-gost.service (Relay Listener -> 127.0.0.1)"]
    SbExit["server-agent + sing-box (node-<id> Metering)"]
  end

  Workloads --> SingBoxCP
  Workloads --> GostCP
  PortGov --> SingBoxCP
  PortGov --> GostCP
  AnsibleQ -->|"ansible-worker / NodeSshEngine"| GostEntry
  AnsibleQ -->|"ansible-worker / NodeSshEngine"| GostExit
  SingBoxCP -->|"WS v2 (blossom-agent.v2)"| SbTransit
  SingBoxCP -->|"WS v2 (blossom-agent.v2)"| SbExit
  GostEntry ==>|"Encrypted WSS / MWSS / QUIC / TLS Chain"| GostExit
  GostExit -->|"Loopback 127.0.0.1:<nodePort>"| SbExit
  SubGate -->|"Gated Transit + Direct Entrances"| Subscriber["Clash / sing-box Clients"]
```

---

## 2. Core Architectural Decisions

| ID         | Decision                                                        | Rationale & Boundary                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| ---------- | --------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **UHR-01** | **Host Workload Registry (`host_workload`)**                    | Decouples host identity (`server`) from runtime engines (`sing-box`, `gost-v3`, future `wireguard`/`tailscale`/`frp`/`caddy`). Tracks `reconciler` (`server-agent`, `ansible-systemd`, `ssh-systemd`), `desiredConfigHash`, `appliedConfigHash`, `runtimeState`, and `reconcileState` per `(server_id, engine, instance_key)`. Retains `server.proxyEnabled` synchronized with the `sing-box` workload for zero-regression compatibility.                                                                                                                    |
| **UHR-02** | **Host-Wide Port Governance (`listener_claim` v2)**             | Expands `listener_claim.owner_kind` to `('subscriber_inbound', 'peer_inbound', 'port_forward', 'gost_service', 'workload_service')`. Every listener across `sing-box` and `gost-v3` reserves `(server_id, port)` atomically, preventing cross-engine port collisions and feeding `requiredPortsFor` firewall inspection/sync automatically.                                                                                                                                                                                                                  |
| **UHR-03** | **GOST v3 First-Class Tunnel Engine**                           | Models `gost_tunnel`, `gost_tunnel_hop`, and `gost_hop_endpoint` in PostgreSQL and compiles deterministic per-host GOST v3 JSON configurations (`services[]` + `chains[]`). Managed relay hops auto-provision matching `relay` listeners, claim ports in `listener_claim`, encrypt hop auth secrets with AES-256-GCM (`managed-credential-crypto.ts`), and optionally bind Blossom `managed_certificate` TLS material.                                                                                                                                       |
| **UHR-04** | **`sing-box` ↔ GOST Localhost Short-Circuit & Single Metering** | When a `gost_tunnel` targets a Blossom `sing-box` subscriber `node` residing on the same host as the final managed GOST hop, the compiler routes the exit forwarder to `127.0.0.1:<node.listenPort>`. When `exposeInSubscription = true`, `TransitRelayOverlay` and `applyPublishGate` advertise `<entryHost>:<listenPort>` with the exit node's protocol/TLS/Reality/credentials **only** once both the GOST workloads and the exit `sing-box` revision have converged. Subscriber billing continues to happen **once** at the exit `sing-box` `node-<id>`. |
| **UHR-05** | **Dual-Auth Ansible & Direct-SSH Reconciliation**               | Unifies `static_key` and `ca` SSH authentication across `NodeSshEngine` and `ansible-worker` (`credentials.ts` + `worker.py`). GOST v3 workloads can be reconciled either immediately over `NodeSshEngine` (`blossom-gost.service` with atomic candidate validation & LKG rollback) or across fleets via the built-in `deploy-gost-tunnel.yml` Ansible playbook (including `--check` dry-runs) — enabling pure-SSH transit hosts with zero `server-agent` overhead.                                                                                          |
| **UHR-06** | **Deterministic Offline Build & Truthful Handbook**             | Replaces runtime `cdn.jsdelivr.net` plugin fetches in `app/project.inlang/settings.json` with local `@inlang/plugin-*` devDependencies so `pnpm test`, `pnpm build`, and Docker builds succeed offline. Updates `AGENTS.md` and `docs/development/*.md` to reflect the pure Node.js + `pg` + `pg-boss` + `ansible-worker` architecture accurately.                                                                                                                                                                                                           |

---

## 3. Data Model & Domain Contracts

### 3.1 Pluggable Workload Descriptor (`packages/domain/src/host-workloads.ts`)

Every supported or reserved workload engine is declared once in a portable descriptor catalog:

- **Active Engines**:
  - `sing-box`: Supervised by `server-agent` over WebSocket v2 (`blossom-agent.v2`), compiled by `app/src/orpc/proxy/singbox.ts` + `managed-singbox.ts`.
  - `gost-v3`: Supervised by `systemd` (`blossom-gost.service` with `/etc/blossom/gost/config.json`), compiled by `app/src/orpc/proxy/gost-compiler.ts`, reconciled via `ssh-systemd` or `ansible-systemd` (`deploy-gost-tunnel.yml`).
- **Reserved Extension Descriptors** (extensibility contract for future engines):
  - `wireguard` (Kernel/userspace L3 mesh tunnel),
  - `tailscale` (Zero-config control/management overlay),
  - `frp` (NAT traversal reverse proxy),
  - `caddy` (Camouflage web front & reverse proxy).

### 3.2 Database Schema Additions

1. **`app/src/db/workload-schema.ts` (`host_workload`)**:
   - `id` (PK), `server_id` (FK `server.id` `ON DELETE CASCADE`), `engine` (`text`), `instance_key` (`text`, default `'default'`).
   - `reconciler` (`'server-agent' | 'ansible-systemd' | 'ssh-systemd'`), `enabled` (`boolean`).
   - `desired_version`, `installed_version`, `desired_config_hash`, `applied_config_hash`.
   - `runtime_state` (`'unknown' | 'installing' | 'starting' | 'running' | 'stopped' | 'degraded' | 'failed' | 'crash_loop'`).
   - `reconcile_state` (`'synced' | 'pending' | 'applying' | 'failed'`).
   - `systemd_unit`, `config_path`, `last_reconciled_at`, `last_job_id` (FK `automation_job.id` `ON DELETE SET NULL`), `last_error`, `metadata_json`.
   - Unique index on `(server_id, engine, instance_key)`.

2. **`app/src/db/gost-schema.ts` (`gost_tunnel`, `gost_tunnel_hop`, `gost_hop_endpoint`)**:
   - `gost_tunnel`:
     - `id`, `name`, `remark`, `enabled`, `mode` (`'port_relay' | 'standalone_service'`).
     - `entry_server_id` (FK `server.id` `ON DELETE RESTRICT`), `listen_address` (`'::'`), `listen_port` (`1..65535`), `network` (`'tcp' | 'udp' | 'both'`), `handler_type` (`'tcp' | 'udp' | 'auto' | 'socks5' | 'http' | 'relay'`), `listener_type` (`'tcp' | 'udp' | 'wss' | 'mwss' | 'tls' | 'quic' | 'kcp'`).
     - `entry_auth_username`, `entry_auth_secret_ciphertext` (AES-256-GCM optional auth for standalone/proxy handlers).
     - `target_node_id` (FK `node.id` `ON DELETE RESTRICT`, nullable) XOR (`target_address`, `target_port`) for `port_relay` mode.
     - `expose_in_subscription` (`boolean`, default `false`), `subscription_name` (`text`, nullable).
     - `revision` (`integer`), `created_at`, `updated_at`.
   - `gost_tunnel_hop`:
     - `id`, `tunnel_id` (FK `gost_tunnel.id` `ON DELETE CASCADE`), `hop_index` (`integer >= 1`), `name`, `selector_strategy` (`'round' | 'rand' | 'fifo'`), `max_fails` (`integer`), `fail_timeout_seconds` (`integer`).
   - `gost_hop_endpoint`:
     - `id`, `hop_id` (FK `gost_tunnel_hop.id` `ON DELETE CASCADE`), `name`.
     - `server_id` (FK `server.id` `ON DELETE RESTRICT`, nullable — managed Blossom relay host when set, external endpoint when null).
     - `dial_address`, `dial_port` (`1..65535`), `listen_address` (`'::'`), `listen_port` (claimed in `listener_claim` when `server_id` is set).
     - `connector_type` (`'relay' | 'socks5' | 'http' | 'sni' | 'sshd'`), `dialer_type` (`'wss' | 'mwss' | 'tls' | 'mtls' | 'quic' | 'kcp' | 'ws' | 'mws' | 'h2' | 'grpc' | 'ssh' | 'tcp'`).
     - `tls_server_name`, `certificate_id` (FK `managed_certificate.id` `ON DELETE RESTRICT`, nullable), `tls_secure` (`boolean`).
     - `transport_options_json` (validated non-secret transport metadata: `path`, `host`, `muxKeepAlive`, `kcpMode`, etc.).
     - `auth_username`, `auth_secret_ciphertext` (AES-256-GCM with AAD bound to endpoint id).

3. **`listener_claim` Constraint Upgrade**:
   - Migration updates `listener_claim_owner_kind` CHECK constraint to allow `'gost_service'` and `'workload_service'`.

---

## 4. Software Workflows & Safety Invariants

### 4.1 Host Onboarding → Workload Enablement Lifecycle

1. **Onboard Host**: Add single VPS or Bulk CSV Import as SSH-first (`proxyEnabled = false` or `true`). SSH probe or first Ansible `gather_facts` populates `server.osFacts`.
2. **Inspect & Govern**: `/admin/servers/$serverId/overview` displays OS/hardware facts, tags, host groups, SSH health, active workloads, and cross-workspace networking links. `/admin/servers/$serverId/workloads` displays the Pluggable Workload Registry and Host Port Allocation Map.
3. **Enable Workloads on Demand**:
   - Enable **`sing-box`**: One-click SSH install or Ansible `deploy-blossom-agent` playbook sets `proxyEnabled = true`, registers `host_workload(engine='sing-box')`, redeems 15-min OAuth grant, and converges WS v2 config.
   - Enable **`GOST v3`**: Creating a `gost_tunnel` touching Host A (entry) and Host B (relay/exit) registers `host_workload(engine='gost-v3')` on both hosts, reserves ports in `listener_claim`, and marks `desiredConfigHash` pending until synced via 1-click **Sync GOST** (receiver-first: Exit → Mid-Hops → Entry) over SSH or Ansible `deploy-gost-tunnel`.

### 4.2 `sing-box` Provisioning & Config Inspection Flow

1. **Smart Credential & Reality Generation**: Creating a VLESS+Reality or Shadowsocks-2022 node generates valid X25519 `private_key` + copyable derived `public_key`, `short_id`, UUIDv4, or cipher-length-matched base64 PSK in one click, and supports VLESS `xtls-rprx-vision` user flow end-to-end.
2. **Redacted Config Inspector**: Operators can inspect the exact compiled `sing-box` JSON (and `gost.json`) for any host with all credentials/private keys redacted (`[REDACTED]`), along with digest, schema validation status, and zero-user pruned node diagnostics.

### 4.3 Multi-Host Tunnel & Publish Gate Flow

1. **Port Collision Prevention**: Saving any Node, Peer Inbound, Port Forward, or GOST Tunnel/Hop checks `listener_claim` transactionally across all engines on the target host.
2. **Firewall Cohesion**: `Firewall` inspection and sync automatically include `gost_service` and `workload_service` port claims alongside `sing-box` and SSH ports.
3. **Publish Gate & Traffic Suspension**:
   - A GOST-fronted `sing-box` node with `exposeInSubscription = true` is withheld from `/api/sub/$token` until every hop's `host_workload` has `reconcileState === 'synced'` (`appliedConfigHash === desiredConfigHash` and `runtimeState === 'running'`) AND the exit `sing-box` server has applied its `desiredRevisionSeq`.
   - Disabling or traffic-suspending (`server_traffic_quota.suspended_at`) either the entry transit host, any intermediate managed hop host, or the exit host **immediately** removes the projected entrance from subscriptions.

---

## 5. UX & Information Architecture Contract (`ui-design.md` R1–R5)

- **Zero Nested Cards / Zero AI Slop**: Strict single-scroller `WorkspaceViewport` / `WorkbenchViewport` hierarchy, `PageHeader` → `PageToolbar` → `PageContent`, `Table variant="pane"`, Coss UI primitives (`Card`, `Select`, `Tabs variant="underline"`, `ToggleGroup`, `Empty`, `Skeleton`), semantic CSS tokens in `app/src/styles.css` (light & `.dark`).
- **Capability-Aware Server Workspace**:
  - Persistent Host Hub links (`Host Groups`, `Bulk Import`, `SSH CA & Keys`) and role/tag/query URL filters in `ServerSidebar`.
  - Pure-SSH hosts hide irrelevant `sing-box`-only tabs while highlighting `Overview`, `Workloads & Ports`, `Files`, `Firewall`, `Logs`, `Terminal`, `Connection`, and `Settings`.
  - New `Workloads` tab (`/admin/servers/$serverId/workloads`) combines the Pluggable Runtime Registry, Redacted Engine Config Inspector (`sing-box` JSON & `gost.json`), and Unified Host Port Allocation Map.
- **GOST v3 Tunnels & Topology**:
  - New `/admin/networking/tunnels` section in Networking (Recipe R1 dense table + right inspector + multi-hop tunnel editor + redacted per-host config preview + 1-click SSH / Ansible deploy).
  - `/admin/networking/topology` gains layer toggles (`Peer Links`, `Port Forwards`, `GOST Tunnels`) with accessible `TopologyList` parity and fixed `?server=` deep-linking to `Routing`.
- **100% Paraglide Localization**: Every visible string, breadcrumb, badge, enum display helper, dialog, and playbook variable localized in both `app/messages/en.json` and `app/messages/zh-cn.json` with `i18n-integrity.test.ts` green.
