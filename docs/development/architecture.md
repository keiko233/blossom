# Architecture

Blossom is a self-hosted Node.js + PostgreSQL + Rust + Ansible control plane unifying physical/virtual host operations, `sing-box` proxy orchestration, and pluggable host workloads (such as GOST v3 encrypted relay chains).

```text
 browser ──SSR/server fns/WS──┐
 MCP clients ──/api/mcp───────┤                      ┌───────────────┐
 proxy clients ─/api/sub/…────┼──▶  app/ (TanStack   │  PostgreSQL   │
 server-agent ─/api/agent/*───┤     Start, Nitro, ──▶│  (Drizzle +   │
 ansible-worker ─/api/internal┘     NodeSshEngine)   │   pg-boss)    │
        ▲                                            └───────────────┘
        │  desired state (sing-box config, GOST v3 chains, TLS certs, playbooks)
        └─ heartbeats, applied revisions, workload digests, OS facts, traffic deltas
```

- **`app/`** (`@blossom/app`) is the unified control plane running on Nitro (`node-server`): admin operational workstation, user dashboard, authentication, subscription output, the agent API, in-process `NodeSshEngine` (WebSSH PTY, SFTP, direct systemd workload sync), `pg-boss` maintenance/automation scheduling, and the MCP API.
- **`packages/domain/`**, **`packages/contracts/`**, and **`packages/database/`** contain portable domain rules (including `@blossom/domain/host-workloads` and `@blossom/domain/gost-tunnel`), browser-safe validation contracts, and `node-postgres` connection management respectively. They expose explicit TypeScript source entry points; their tests run in the app's Vitest suite. The database server entry is denied in client builds.
- **`crates/`** (`server-agent`) is the root Rust Cargo workspace (15 `blossom-*` library crates + `server-agent` binary). One agent runs per `sing-box`-enabled proxy host, owns one `sing-box` process, and reconciles it to the desired state the app serves. See [Server agent](server-agent.md).
- **`worker/`** (`ansible-worker`) is an optional isolated Python container consuming `pg-boss` (`automation.run`) jobs with ephemeral `0700` `tmpfs` SSH credentials to execute built-in and custom Ansible playbooks (`onboard-ssh`, `baseline-hardening`, `os-upgrade-reboot`, `deploy-blossom-agent`, `deploy-gost-tunnel`, `rebuild-proxy-host`, `reinstall-os`).

The data model is **Host-First (`server` → `host_workload` / `listener_claim`)**: every `server` row represents a managed host (pure-SSH when `proxyEnabled = false`, or running `server-agent` + `sing-box` when `proxyEnabled = true`) with OS facts, tags, host groups, SSH profile, and pluggable workloads (`sing-box`, `gost-v3`, and reserved extension slots) sharing a host-wide port registry (`listener_claim`). Plans, groups, subscriptions, peer links, port forwards, GOST tunnels, rules, certificates, redeem codes, announcements, settings and audit logs hang off that in `app/src/db/*-schema.ts`.

## Request surfaces

Established. Know which surface you are on, because they authenticate differently.

| Surface                  | Where                                                                             | Authentication                                                 | Notes                                                                                                                                                                            |
| ------------------------ | --------------------------------------------------------------------------------- | -------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| SSR pages and routes     | `app/src/routes/`                                                                 | better-auth session; role checked in `beforeLoad`              | `(admin)` requires `role === "admin"`, `(user)` and `(auth)` have their own groups.                                                                                              |
| Server functions         | `app/src/query/*.ts`, `app/src/lib/auth.tsx`                                      | session; admin ones call `ensureAdmin()`                       | The application API for the UI. All admin CRUD lives here.                                                                                                                       |
| Agent API (oRPC)         | `app/src/orpc/router/index.ts`, `app/src/orpc/proxy/agent.ts`                     | per-server `Authorization: Bearer` token                       | The only procedures in the oRPC router: `agent.getConfigV3`, `agent.heartbeat`, `agent.reportTraffic`.                                                                           |
| Agent WebSocket          | `app/src/routes/api/agent/ws.ts`                                                  | per-server optional static backup token or OAuth machine token | One outbound `/api/agent/ws` connection per server; the bearer is checked before the upgrade. Static backup tokens serve v1/v2 when enabled; OAuth machine tokens serve v2 only. |
| Admin PTY WebSocket      | `app/src/routes/api/admin/servers/$id/pty/ws.ts`                                  | better-auth admin session + same-origin check                  | Human-only browser terminal relayed to one enrolled agent; no server function or MCP tool exposes it.                                                                            |
| Admin installer download | `app/src/routes/api/admin/servers/$id/installation/script/$grantId.ts`            | better-auth admin session + same-origin check                  | Fixed per-server, grant-bound script attachment; never contains the grant and always returns `private, no-store`.                                                                |
| Admin metric WebSocket   | `app/src/routes/api/admin/servers/$id/metrics/ws.ts`                              | better-auth admin session + same-origin check                  | Coalesced live CPU, memory, disk and network samples for one server; idle authority checks run on a timer.                                                                       |
| oRPC mounts              | `app/src/routes/api/$.ts` (OpenAPI), `app/src/routes/api/rpc/$.ts` (RPC)          | same as above                                                  | `/api/*` serves the OpenAPI document (`/api/spec.json`, consumed by the agent codegen); `/api/rpc/*` is the oRPC RPC protocol.                                                   |
| better-auth              | `app/src/routes/api/auth/$.ts`                                                    | its own                                                        | Email/password, magic link, GitHub/Google (when configured), admin and JWT plugins, OAuth provider for MCP.                                                                      |
| MCP                      | `app/src/routes/api/mcp.ts`, `app/src/orpc/mcp/`                                  | OAuth 2.0 bearer; admin actor; `blossom:mcp:*` scopes          | Tools call an in-process oRPC router (`mcpRouter`); write tools need `confirm: true` and are audited.                                                                            |
| Subscription output      | `app/src/routes/api/sub/$token.ts`                                                | the subscription token in the URL                              | Renders a Clash config from the nodes the subscription may use, gated by the publish gate below. Writes an access log.                                                           |
| Misc                     | `api/health.ts`, `api/admin/certificates/…/export/$part.ts`, `.well-known` routes | health: none; others per route                                 | `/api/health` is the container health check.                                                                                                                                     |

### SSH & Automation principals

Interactive WebSSH terminals (`/api/admin/servers/$id/ssh/ws`), SFTP operations, and direct SSH systemd reconcilers execute in-process through `NodeSshEngine` (`ssh2`), supporting `direct`, `jump_ssh`, `jump_agent` (`crates/blossom-ssh-tunnel`), and zero-relay `browser_direct` (`crates/blossom-local-bridge`). Batch fleet playbooks execute in the isolated `ansible-worker`, which authenticates to `POST /api/internal/automation/jobs/$jobId/credentials` with `AUTOMATION_WORKER_TOKEN` to fetch short-lived per-job credentials (`static_key` decrypted ephemerally or 5-minute OpenSSH CA user certificates) plus compiled workload payloads (such as `gost.json`) into a wiped `0700` `tmpfs` workspace. The standalone `ssh_gateway` principal has been retired.

### Agent WebSocket transport

Established. The frozen v1 envelope and payload schemas live in
`packages/contracts/src/agent-ws.ts`; the matching Rust client is added by
PR #112 under `server-agent/src/ws/`. Clients that offer the
`blossom-agent.v2` subprotocol use the v2 session protocol on the same route,
documented in [Agent WebSocket v2](agent-ws-v2.md). The control plane
implements v2 sessions, and the shipped Rust agent selects v2 by default for
both an OAuth credential file and an explicit static backup token. The explicit
`legacy` protocol is the compatibility opt-in for the v1 envelope plus HTTP
poll, heartbeat, and traffic; v2 never downgrades to HTTP. The control plane
authenticates the upgrade request with either the hashed per-server static
backup token or, on v2, a Better Auth machine token whose identity maps to
exactly one server. A pending identity may prove itself in a proof-only lane;
only its exact successful `hello` moves the session fence and supersedes the
active generation.

- **Nitro (`node`, `vercel`)** uses Nitro's `crossws` WebSocket support. The
  route returns a `426` response carrying crossws hooks; the Node and Vercel
  presets perform the actual upgrade. Vercel welcomes include a 240-second
  `reconnectBeforeSeconds` hint because the function's `maxDuration` bounds a
  connection. When `REDIS_URL` is set, a Redis pub/sub backplane relays
  `config.notify` / `update.trigger` frames to the instance holding the agent.
- **Cloudflare** uses one `AgentSessionDO` Durable Object per server. The Worker
  authenticates first and forwards the upgrade to the object, which uses the
  WebSocket Hibernation API (`acceptWebSocket` + attachments), not an in-memory
  socket map. The Worker-to-object notification path is internal, and no
  Redis service is required.
- Publish-gate mutations and desired-version changes emit best-effort pushes
  after their SQL mutation commits. A missing socket, unavailable Durable
  Object, or unreachable Redis never changes the mutation result; HTTP polling
  and heartbeats remain the fallback.
- The admin terminal adds a second WebSocket surface. The browser connects to
  `/api/admin/servers/<id>/pty/ws`, which accepts only an admin better-auth session
  with a same-origin `Origin`. The route relays `pty.*` frames to exactly the
  agent connection identified by `wsConnectedAt`; it does not accept a host,
  port or command. Nitro keeps the relay in process (or on the Redis
  backplane), while Cloudflare forwards the browser upgrade into the same
  `AgentSessionDO` that holds the agent socket. The agent advertises `pty-v2`
  on the default transport (or `pty-v1` in explicit legacy mode) only when
  started with `AGENT_PTY_ENABLED=true` and not running as root. The browser
  shows the terminal as connected only after `pty.started`. Session open
  and close are written to `admin_audit_log` as metadata only; terminal bytes are
  never stored. Both relays re-check the admin session, the user's admin role,
  the server and the agent connection every 30 seconds, and close the shell
  with `authorization_revoked` on failure. The Durable Object re-checks from a
  storage alarm, so it also runs while the object hibernates, and it stores the
  better-auth session row id, never the cookie or bearer token. A database
  error or a 10-second timeout counts as a failed check.
- The admin metric stream is a third WebSocket surface. The browser connects to
  `/api/admin/servers/<id>/metrics/ws`, which accepts only an admin session with
  a same-origin `Origin`. Nitro keeps one sampler per server/session and shares
  it across viewers; the sampler polls a v1 agent or subscribes once to a v2
  agent, so two-second sampling is coalesced. Idle viewers are re-authorized on
  a 30-second timer against the admin session, server enablement, capability and
  exact agent session. Cloudflare forwards the upgrade into the same
  `AgentSessionDO`, which owns the sampler and authority timer. Live samples are
  never persisted; the browser keeps a bounded window. Coalescing is per
  process: several Nitro instances each sample unless `REDIS_URL` relays agent
  replies, and the Cloudflare sampler's timer keeps the Durable Object active
  while viewers are connected instead of hibernating.

### Agent-executed ACME

Established. ACME orders run on the designated `server-agent`, selected by
`managed_certificate.issuer_server_id` or lazily from an enabled certificate
binding that advertises `acme-v1`. The app creates a fenced
`certificate_issuance_job` row before sending `acme.issue` over the agent
WebSocket; the job id, issuer server, certificate generation, and expiry are
checked again before a result is committed.

- `http-01` uses a temporary responder on the issuer host (port 80 by default,
  configurable with `AGENT_ACME_HTTP_BIND`).
- `dns-01` sends only the exact `_acme-challenge.<domain>` TXT value to the
  control plane. The Cloudflare adapter creates/deletes the record; without a
  Cloudflare token the TXT values are shown for administrator approval and
  manual continuation. DNS credentials never leave the control plane.
- `acme.result` is accepted only from the job's issuer server and only while
  that job is the current generation and unexpired. The returned chain and key
  are validated together, the key is encrypted with `CERTIFICATE_MASTER_KEY`,
  and bound servers receive a best-effort `config.notify`.
- Existing active material and bindings are not rewritten by the migration.
  Rows remain `legacy_control_plane` until a later generation needs issuance;
  then the issuer is resolved and the row moves to `agent_delegated`. An
  existing in-flight legacy ACME order is not resumed: active material keeps
  serving, and the operator can renew to start a new agent job.

The server detail page requests live telemetry through an admin-authenticated,
uncached endpoint. Each request targets the currently recorded WebSocket
session and expires after 2.5 seconds. Normal refreshes request one sample at
a time, and port and interface inspection runs on demand. Telemetry frames
are handled in memory (and relayed over Redis when a Nitro backplane is
configured). They do not write to PostgreSQL. Agents without
`telemetry-v1` continue using their existing transport and update policy.

Host history is the only telemetry that reaches PostgreSQL. v2 agents send a
separate 60-second history sample that the v2 session records through
`recordServerMetricMinuteV2`
(`app/src/query/server-metric-store.ts`), with the same statement fencing the
exact `server.wsSessionId` as the upsert, so a replaced or disabled socket
cannot write. The cadence starts in the handshake, independent of any browser
viewer. v1 agents keep transient live telemetry and do not write host history.
Each write also removes one bounded batch of minutes older than the 30-day
retention. A scheduler can call `GET` or `POST
/api/maintenance/server-metrics` with `Authorization: Bearer
$MAINTENANCE_TOKEN`; batch size and batch count are clamped. The same token
authenticates `GET` or `POST /api/maintenance/managed-rollouts`, which runs a
bounded managed-rollout sweep (limit clamped to 50) and delivers its
post-commit follow-ups; it is a no-op while managed activation is disabled.
The same token authenticates `GET` or `POST /api/maintenance/server-traffic`,
which rolls elapsed quota periods, archives one cycle row per stored period,
resets live counters and clears only automatic quota suspensions; its limit is
clamped to 200. No platform scheduler is configured in this repository: Node
deployments need an external systemd timer, CronJob or equivalent; Vercel Cron
can call any of these routes with its secret; Cloudflare needs an
operator-added Cron Trigger or external scheduler.

## Runtimes and deploy targets

Established. Blossom is standardized on a pure self-hosted **Node.js (`node-server` Nitro preset)** deployment target (`app/vite.config.ts`) backed by **`node-postgres` (`pg`)** and **`pg-boss`** (retired Cloudflare Workers, Durable Objects, Vercel, and `neon-http` dual-track targets in [Self-Hosted Node & SSH Hub spec](../spec/2026-12-16-self-hosted-ssh-hub-ansible/README.md)).

- **Nitro (`node-server`)** builds `app/` into `.output/` with native WebSocket upgrade support (`crossws`, optional `REDIS_URL` multi-instance pub/sub backplane).
- **Database driver (`pg`)**: `packages/database/src/driver.ts` resolves `DatabaseDriver.NodePg` (`node-postgres`) with full support for interactive PostgreSQL transactions (`db.transaction`), `pg_advisory_lock` (`AUTO_MIGRATE=true` on container boot), and `LISTEN/NOTIFY` (streaming live `ansible-worker` events over SSE).
- **Built-in `pg-boss` scheduler**: `app/src/lib/maintenance-scheduler.ts` (`MAINTENANCE_SCHEDULER_ENABLED`, default `true`) schedules periodic metric pruning, managed-rollout sweeps, server-traffic quota rollovers, certificate maintenance, and automation cron schedules inside PostgreSQL without requiring external CronTriggers; `/api/maintenance/*` (`Authorization: Bearer $MAINTENANCE_TOKEN`) remains available for manual or external invocation.
- **Host Workloads & Port Governance**: `host_workload` (`app/src/db/workload-schema.ts`) tracks desired vs. applied config digests and runtime state per `(server_id, engine, instance_key)` (`sing-box`, `gost-v3`, and extensible runtime slots). Every host listener across all engines (`subscriber_inbound`, `peer_inbound`, `port_forward`, `gost_service`, `workload_service`) reserves `(server_id, port)` in `listener_claim`, feeding firewall inspection and preventing cross-engine port collisions.
- **Docker**: the root `Dockerfile` builds the app into a self-contained `node:26-alpine` image bundling `app/drizzle/` for optional startup `AUTO_MIGRATE=true`; `worker/Dockerfile` builds the isolated `ansible-worker`; `server-agent/Dockerfile` is a thin Alpine runtime whose entrypoint downloads `server-agent` and `sing-box` into `/data`. The root Dockerfile copies each workspace package's `package.json` before `pnpm install --frozen-lockfile`, so any new package under `packages/` needs a matching `COPY` line there and in `docker.yml`.

## Publish gate

Established. The subscription endpoint and the agent both compile from the same desired-state rows, but an agent only learns of a change on its next poll. Without care, a subscription fetched in that window would advertise config the agent is not serving yet.

The gate resolves it:

- Mutations covered by the gate (criterion below) call `recordConfigChange` (`app/src/query/config-change.ts`) with the pre-change snapshot (`prevRow`) and the affected server ids. It bumps `server.desiredRevisionSeq` for each affected server first, then writes a `config_change` row and links it to those servers. It does this inside the caller's transaction on `node-postgres`; on `neon-http` the statements commit individually, which is why the bump comes first. It is a no-op when no server is affected (for example a plan with no nodes).
- Credential rotation (`rotateSubscriptionCredentials` in `app/src/query/subscription-write.ts`, used by the admin reset and the owner self-service rotation) is the exception to "bump, then record in separate statements": it writes the new credentials, the server bumps, the `config_change` row and its links as **one SQL statement** with data-modifying CTEs, so it is atomic on `neon-http` too, and the subscription row is locked `FOR UPDATE` so concurrent rotations chain their `prevRow`. This only holds while readers keep their order: the subscription route reads the subscription row before the pending changes, and `agent.getConfigV3` reads the server's sequence (auth middleware) before compiling credentials. Do not reverse either.
- The agent reports the revision it applied in its heartbeat; the app stores it as the server's applied sequence.
- `app/src/lib/publish-gate.ts` (the pure half) replays changes that are ahead of a server's applied sequence backwards from their `prevRow` snapshot. Additions and enablements are withheld until applied; removals and disables take effect immediately, because withholding nothing new can never strand a client.
- `desiredRevision` pairs the server's sequence with a content hash of the desired state (`packages/domain/src/config-revision.ts`); the agent treats it as opaque.

### Traffic suspension

Established. A server traffic suspension lives on `server_traffic_quota.suspended_at` and is independent of `server.enabled`: the agent stays authenticated and connected for heartbeats, telemetry, logs, SSH/PTY, traffic reporting and quota accounting, but the server serves no subscriber traffic. Every serving decision applies `serverNotTrafficSuspended` (`app/src/query/server-traffic-serving.ts`), the SQL form of the domain `isServerServable`: the agent-config compile uses the server as if it had no nodes (`inbounds: []`), subscription and dashboard node queries hide its nodes, and port forwards are omitted when either the transit server or the targeted exit node is suspended. `server.enabled` remains unchanged on suspension, so authentication, authority and accounting checks must not add the predicate.

Managed networking keeps peer plumbing intact for a suspended server: peer inbounds, linked outbounds and routing that carries inter-server links continue to compile, so the server remains a reachable hop for other agents. Its subscriber inbounds and port-forward listeners are removed, since those are the only subscriber-facing managed listeners. A managed relay chain for subscribers must therefore terminate at, and never transit through, a suspended server. The payload is derived from the live suspension flag rather than frozen into the managed stage intent, so the desired-revision hash changes on suspend and resume. Suspend and resume still record a `server`-kind publish-gate change (`prevRow.enabled` is `true` on suspension and `false` on resume) and push `config.notify`, as required by the gate rules below: a suspension takes effect immediately through the serving filters while its revision bump drives the empty compile, and a resume withholds the restored nodes and relayed entrances until the agent applies.

### Criterion and exceptions

Record a change when **the agent must apply new state before the subscription may safely advertise the result**: the subscription payload would otherwise describe something the agent is not serving yet. The kinds the gate understands are `node`, `credential`, `authorization` and `server` (plus a `certificate` kind that exists in `CONFIG_CHANGE_KINDS` and the gate's tests but that no mutation path records today). In practice, from the header of `app/src/lib/publish-gate.ts` and the call sites in `app/src/query/`:

- Recorded: node create/update/enable/delete (an update records only when the node's config actually changed, and a node created disabled records nothing, since disabled nodes are in neither payload); credential creation (new subscription) and rotation (credential reset); authorization changes (subscription plan/status/expiry, plan-to-group bindings, group membership, user ban/unban); server enable/disable; server traffic suspension/resume (a suspension records the removal and still bumps the revision so the agent compiles the empty state; a resume records the freshly-enabled contract so the server's nodes and linked relay entrances wait for the agent to apply). The gate hides removals (node deletion, disabling, revoked access, traffic suspension) immediately rather than waiting for the agent.
- Not recorded, by design:
  - **Certificate rotation/renewal.** It changes the agent's desired state, which the revision hash already carries, but never the client-facing payload (same domains/SNI).
  - **Node or server address and name edits.** The address is resolved client-side and the agent listens on a wildcard, so there is no agent-side state to wait for.
  - **Routing rule edits** (`app/src/query/rules.ts`). Server-side rules ride the compiled sing-box config, which is hashed into `desiredRevision`; client-side rules only change the Clash payload.
  - Anything that touches no server (the call is a no-op).

When you add a mutation, work out which of those cases it is. If it falls under the recorded cases, add the `recordConfigChange` call, store a `prevRow` the gate can replay (see the `*PrevRow` types in `publish-gate.ts`), and add a case to `lib/publish-gate.test.ts`. If it only changes state carried by the revision hash or the client-only payload, no record is needed. If you cannot tell, read the header comment of `publish-gate.ts` and the nearest existing mutation of the same kind rather than guessing, and note the decision in your change description.

## Security boundaries

Established.

- Admin operations are never reachable through the agent API. The oRPC router is deliberately limited to `agent.*` (see the comment in `app/src/orpc/base.ts`).
- A static backup token is optional and stored hashed (`server.agentTokenHash`); only a non-secret prefix and whether the backup is enabled are shown, and the plaintext is returned once on enable/reset. DTOs strip the hash (`ServerDTO`).
- Rule-set import is the only admin operation that makes outbound requests to GitHub. It talks only to the allowlisted `api.github.com` and `raw.githubusercontent.com` hosts for `SagerNet/sing-geosite` and `SagerNet/sing-geoip`, never interpolates a user-supplied URL/host/path/ref, pins the content to a commit (or the content SHA-256 when the API is unavailable), rejects redirects, times out after 10 seconds, caps the stream at 512 KiB and validates the SRS container before storage.
- SSH is the second outbound admin surface (being built under the [SSH spec](../spec/2026-11-29-ssh-terminal-integration/README.md)). Every server-side SSH target, and every `jump_agent` target, must pass `@blossom/domain/ssh-ssrf`: resolve the host once, check every returned address, then dial the IP literal. Unspecified, loopback, link-local/metadata, NAT64 and other embedded-IPv4 ranges are always refused; private ranges (RFC 1918, CGNAT/Tailscale, ULA) are refused unless `SSH_ALLOW_TARGET_CIDRS` covers them; non-canonical numeric IPv4 forms are rejected. The planned engines also require an `SSH-2.0-` banner before authenticating and report only normalized error codes, never raw remote banners.
- Audit logs and MCP tool results run through a redactor (`app/src/orpc/mcp/redact.ts`) that masks sensitive keys, bearer tokens and PEM blocks.
- Certificate private keys are encrypted at rest with an AES-256-GCM envelope keyed by `CERTIFICATE_MASTER_KEY` (`app/src/lib/certificate-crypto.ts`).
- SSH CA and static private keys are the only persisted SSH secrets (superseding Decision A4). They are encrypted with an AES-256-GCM envelope keyed by `SSH_CREDENTIAL_MASTER_KEY` (`app/src/lib/ssh-crypto.ts`); the envelope names its master key (`kid`, also stored as `key_id`) and the AAD is `<kind>:<row id>:<key_version>`, so a ciphertext copied to another row or replayed after rotation does not decrypt. SSH DTOs (`packages/contracts/src/ssh.ts`) are strict and never carry ciphertext or the security audit snapshot. Ephemeral bootstrap passwords are never written to PostgreSQL, logs, DTOs or `admin_audit_log`.
- The agent never trusts inline certificate material or control-plane paths from the config; it injects only local paths it has validated.
- ACME issuance is job-fenced by an unguessable job id, the authenticated issuer server, the certificate generation, and an expiry. DNS challenge acknowledgements also echo the exact TXT value, so a delayed ack cannot release a different challenge for the same name.
- The agent keeps ACME account/challenge values and certificate private keys in redacting/zeroizing wrappers, never logs them, and returns private material only to the control plane, which encrypts it at rest.
