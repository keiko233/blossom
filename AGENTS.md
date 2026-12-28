# AGENTS.md

Blossom is a self-hosted unified host management and network runtime control plane: a TanStack Start (React 19, SSR, Nitro `node-server`) app in `app/` with shared packages in `packages/{domain,contracts,database}` backed by PostgreSQL/Drizzle (`pg`), `pg-boss` maintenance/automation scheduling, and better-auth; an optional isolated Python `ansible-worker` container in `worker/`; and a Rust Cargo workspace under `crates/` (producing `server-agent`, with Docker/OpenAPI/packaging assets in `server-agent/`) that supervises `sing-box` per proxy host alongside extensible host workloads such as GOST v3 tunnels. See [README.md](README.md) for setup, deployment, and environment variables.

## Mandatory Reading: Development Standards

Before starting non-trivial repository work, read the [handbook index](docs/development/README.md) and the guides that apply to your area:

| Working on                                                                   | Read                                                         |
| ---------------------------------------------------------------------------- | ------------------------------------------------------------ |
| System layout, request surfaces, deploy targets, publish gate, security      | [Architecture](docs/development/architecture.md)             |
| React/TypeScript style, grouping, UI composition, `data-slot`, `cva`         | [TypeScript and React style](docs/development/typescript.md) |
| App layout, TanStack Start/Router/Form, i18n, formatting, lint               | [App conventions](docs/development/app.md)                   |
| Admin UI layout, scroll ownership, page chrome, loading, anti-slop rules     | [UI design standard](docs/development/ui-design.md)          |
| Server functions, oRPC/agent API, MCP, Drizzle schema, migrations, env, auth | [API, data and auth](docs/development/api-data-auth.md)      |
| Rust style, crate layout, visibility, ports, error handling, async, testing  | [Rust code guide](docs/development/rust.md)                  |
| `crates/` architecture, OpenAPI client, sing-box supervision, updates        | [Server agent](docs/development/server-agent.md)             |
| Generated files and the commands that regenerate them                        | [Generated files](docs/development/generated-files.md)       |
| Tests and which checks to run for a change                                   | [Testing and verification](docs/development/testing.md)      |
| Commands, CI, workflows, worktrees, git hooks, commits                       | [Workflow](docs/development/workflow.md)                     |

Plans and redesign roadmaps live under [docs/spec/](docs/spec/) and [docs/roadmap/](docs/roadmap/README.md). They record proposals and phased execution contracts; they do not replace `AGENTS.md` or `docs/development/`.

## 0. Synchronization Policy

`CLAUDE.md` imports this file, so every agent tool follows the same instructions. The guides under `docs/development/` are the single source of detailed rules; this file routes to them and restates only what is most often violated.

- When a shared rule changes, update its guide in the same change, and update this file only if it restates that rule.
- Do not copy guide sections into this file; link to them.
- Keep `docs/development/` truthful: mark forward-looking conventions **Recommended** unless already enforced by code, tooling, or CI.

## 1. Think Before Coding

- State your assumptions explicitly before implementing. If multiple interpretations exist or a requirement is ambiguous, surface the tradeoffs or ask instead of guessing silently.
- For small, obvious changes a single sentence is enough; for architecture, schema, workflow, or cross-module work, be explicit.

## 2. Simplicity First

- Write the minimum code that solves the problem. No speculative features, abstractions for single-use code, or error handling for impossible scenarios.
- Do not weaken architectural or security boundaries merely to save lines.

## 3. Surgical Changes

- Every changed line must trace directly to the request. Match surrounding formatting and style; new code still follows the language guides ([TypeScript](docs/development/typescript.md), [Rust](docs/development/rust.md)), even where older adjacent code does not.
- Do not refactor or reformat unrelated code; mention unrelated issues instead of fixing them. Remove only imports, variables, and dead code orphaned by your own change.

## 4. Goal-Driven Execution

- Turn every task into verifiable criteria before editing (a test that reproduces a bug and then passes, a build across deploy targets, `cargo test --locked`, or link checks).
- Run the checks from [Testing and verification](docs/development/testing.md) that fit the changed area, and state plainly what you did not or could not verify.

## 5. Architecture & Security Invariants

Non-negotiable rules restated because violations carry high risk:

- **Admin vs. Agent boundary:** Admin operations are TanStack server functions in `app/src/query/` calling `ensureAdmin()`. A structural test (`app/src/lib/admin-audit.test.ts`) requires every `POST` server function in `app/src/query/` to carry `adminAudit(...)` or be explicitly exempted as user-facing. The oRPC router exposes only per-server `agent.*` procedures (`Authorization: Bearer` matched against hashed `server.agentTokenHash`). See [API, data and auth](docs/development/api-data-auth.md).
- **Publish gate:** Mutations that change state an agent must apply before subscriptions may safely advertise it (node create/update/enable/delete, credential rotation, entitlement changes, server enable/disable) must record a `config_change` via `recordConfigChange`. Certificate rotations, address/name edits, and routing-rule edits must not. See [Architecture](docs/development/architecture.md#publish-gate).
- **Agent & certificate trust:** `crates/blossom-config` / `server-agent` never trusts inline certificate material or control-plane paths from base sing-box configs and always strips `experimental.v2ray_api` / pre-existing `api` services before injecting its own loopback stats service. See [Server agent](docs/development/server-agent.md#safety-invariants).
- **Secrets out of outputs and repos:** Never print, log, paste into docs/tests/commit messages, or commit `app/.env.local` (`*.local`), agent tokens, subscription tokens, OAuth/API secrets, SSH private keys, or certificate private keys. Keep runtime-only credentials (such as ephemeral SSH bootstrap passwords) out of persistent DB columns, logs, DTOs and audit payloads.
- **SSH credentials, automation worker & outbound SSH:** The only persisted SSH secrets are SSH CA and static private keys, stored as AES-256-GCM envelopes under `SSH_CREDENTIAL_MASTER_KEY` (`app/src/lib/ssh-crypto.ts`, AAD bound to the key row and version) and never selected into DTOs or MCP output. Interactive WebSSH/SFTP uses in-process `NodeSshEngine` (`ssh2`, plus `jump_agent` via `crates/blossom-ssh-tunnel` and `browser_direct` via `crates/blossom-local-bridge`); batch playbooks run in the isolated `ansible-worker`, which receives only short-lived per-job credentials (`static_key` or 5-minute user certificates) in `0700` `tmpfs` and never sees master keys. Server-side SSH targets go through `@blossom/domain/ssh-ssrf` (resolve once, verify every address, dial the IP literal). See [Architecture](docs/development/architecture.md#security-boundaries) and the [Self-Hosted SSH Hub & Unified Runtime specs](docs/spec/2026-12-28-unified-host-runtime-platform/README.md).
- **Database & Port Governance:** Blossom standardizes on `node-postgres` (`pg`), supporting interactive PostgreSQL transactions (`db.transaction`), `pg-boss` queues, Advisory Locks (`AUTO_MIGRATE`), and `LISTEN/NOTIFY`. Every host listener across `sing-box` (`subscriber_inbound`, `peer_inbound`, `port_forward`) and pluggable workloads (`gost_service`, `workload_service`) must reserve `(server_id, port)` in `listener_claim` and track convergence in `host_workload`. See [Architecture](docs/development/architecture.md#runtimes-and-deploy-targets).

## 6. Generated Files, Workspaces & i18n

- Run `pnpm` and `cargo` workspace commands from the repo root (app-only: `pnpm --filter @blossom/app <script>`; agent-only: `cargo test --workspace --locked`).
- Never hand-edit generated files (`app/src/route-tree.gen.ts`, `app/src/paraglide/`, `app/drizzle/*/snapshot.json`, `server-agent/openapi/spec*.json`, lockfiles). Regenerate them as documented in [Generated files](docs/development/generated-files.md). After changing the agent-facing OpenAPI surface, regenerate `server-agent/openapi/spec*.json` and rebuild/test `server-agent/`.
- All user-visible UI strings go through Paraglide (`m.some_key()`), with keys added in matching logical order and identical `{placeholder}` parameters to both `app/messages/en.json` and `app/messages/zh-cn.json`. **Zero hardcoded English or Chinese copy** is permitted in routes, workspace navigation, breadcrumbs (`staticData.crumb`), form labels/placeholders, button/dialog/empty/error states, `aria-label`/`sr-only` labels, toasts, `Confirm.call(...)`, or UI renderings of backend catalog/status enums (map slugs/states to `m.*()`). Structural checks in `app/src/lib/i18n-integrity.test.ts` enforce locale key parity, placeholder parity, built-in playbook coverage, and hardcoded-label guardrails. See [App conventions](docs/development/app.md#internationalisation) and [UI design standard](docs/development/ui-design.md#9-i18n-and-tests-for-ui-work).

## 7. Code Style & Conventions

Follow [TypeScript and React style](docs/development/typescript.md), [App conventions](docs/development/app.md), [UI design standard](docs/development/ui-design.md) for admin UI work, and [Rust code guide](docs/development/rust.md). Apply these rules during planning as well as review: new code follows the guides even when adjacent legacy code predates them. Passing `oxfmt`/`oxlint` or `rustfmt`/`clippy` alone is not sufficient; logical grouping, narrow visibility, explicit error handling, and UI consistency are mandatory review checks.

Project-level agent skills live in `.agents/skills/` (with external skills tracked in `skills-lock.json` and package-provided skills linked by `pnpm` via `pnpm-workspace.yaml`): consult `modern-web-guidance` and `coss` / `coss-particles` for UI/CSS/DOM work, and the TanStack skills (`tanstack-router-best-practices`, `tanstack-query-best-practices`, `tanstack-integration-best-practices`, `tanstack-start-best-practices`, `tanstack-form`, `tanstack-table`, `tanstack-virtual`, `react-router`, `router-query`, `react-start`) when building routed pages, loaders, queries, forms, or tables. Route pages should leverage TanStack Router features as documented in [App conventions](docs/development/app.md#routes-and-pages).

## 8. Worktrees

Follow [Worktrees and resource reuse](docs/development/workflow.md#worktrees-and-resource-reuse).

- Place isolated worktrees as siblings of the main checkout named `../blossom-<branch-suffix>` (or a user-selected directory), using typed branches (`feat/`, `fix/`, `docs/`, `refactor/`, `chore/`).
- Check the host filesystem before seeding `target/` (on Linux Btrfs, independent `cp -a --reflink=always` CoW clones may be used when the source target is idle; never share a writable `target/`, `CARGO_TARGET_DIR`, `node_modules/`, database, or dev port across checkouts).
- Pre-existing worktrees (e.g., `t3/*`) belong to separate threads; do not modify or remove them unless instructed.

## 9. Git Branches, Commits, PRs & Side-Effecting Commands

Follow [Workflow](docs/development/workflow.md).

- Commands such as `db:migrate`, `db:push`, `pnpm dev`, and `cargo run` act on `DATABASE_URL` or start long-running processes; verify you target a disposable local database and temporary `--state-dir` before running them.
- All branches must follow the `type/branch` naming convention (`feat/`, `fix/`, `docs/`, `refactor/`, `chore/`, `test/`, `build/`, `ci/`), and PR titles must follow the same Conventional Commits format as commit messages (`type(scope): subject` or `type: subject`).
- Stage explicit paths (`git add path/to/file`), never `git add .` or `-A`.
- Keep commits atomic and buildable; fold corrections into unpushed commits rather than creating fix-up commits. Keep subjects imperative, under 72 characters, without a trailing period.

## 10. Final Review

Before finishing any task: the diff contains only requested changes; generated files are current or untouched; every user-visible string goes through Paraglide in both `en.json` and `zh-cn.json` with `i18n-integrity.test.ts` passing; relevant checks ran (or omissions are explicitly reported); and no secrets, `.env.local` files, or build outputs are staged.
