# Blossom 架构演进规格说明书：纯 Node 自托管、SSH 主机中枢与内置 Ansible 自动化

> **状态**：Draft v1.0（2026-12-16）
>
> **目标仓库**：`keiko233/blossom`
>
> **核心方向**：放弃 Serverless 多目标兼容，收敛为纯自托管 Node 全栈；以 **SSH 堡垒机 / 主机中枢** 为一等底座，通过独立 Docker `ansible-worker` 复用社区运维生态，并将现有 `server-agent`（sing-box）作为标准工作负载叠加其上。

## 1. 核心架构决策（Architectural Decisions）

| 编号 | 决策项 | 结论与边界 | 
| ----- | ----- | ----- | 
| **AD-01** | **弃用 Serverless 部署目标** | 移除 Cloudflare Workers（`wrangler.jsonc`、Durable Objects、`*.cloudflare.ts`、`worker-mailer`）、Vercel（`vercel.json`）及 `DEPLOY_TARGET` 构建期分支，统一固定为 Nitro `node-server`。严格保留与 Workers 无关的 Cloudflare DNS-01（`dns-providers/cloudflare.ts`）与 `CF-Connecting-IP` 头解析。 | 
| **AD-02** | **统一数据库驱动为 `pg`** | 移除 `@neondatabase/serverless`（`neon-http`）适配层，全仓统一使用标准 `node-postgres`（`pg`）连接池，恢复完整数据库事务与 `LISTEN/NOTIFY` 能力。 | 
| **AD-03** | **移除 `crates/blossom-ssh-gateway`** | 纯 Node 自托管已原生具备 `NodeSshEngine`（`ssh2`），移除独立第三方主体 `blossom-ssh-gateway`、`GatewaySshEngine`、`SSH_GATEWAY_URL` 及 gateway 鉴权/表结构；将 `crates/blossom-ssh-tunnel` 复用的 SSRF 校验抽离保留，维持 `jump_agent` 与 `browser_direct`（`blossom-local-bridge`）能力。 | 
| **AD-04** | **统一异步队列与定时调度为 `pg-boss`** | 以 PostgreSQL 原生 `pg-boss` 替代 Cloudflare Cron Trigger，统一承担周期维护任务（metrics、rollouts、traffic、certificates）及后续 Ansible 批量作业队列，零新增 Redis/MQ 依赖；保留 `/api/maintenance/*` 作为手动触发入口。 | 
| **AD-05** | **独立 Docker 容器运行 Ansible** | `app` 容器保持极简纯 `node:26-alpine`（零 Python 依赖）；新增可选 `ansible-worker` 容器（`profiles: ["automation"]`）预装 `ansible-core`、`ansible-runner` 与精选社区 Collections。仓库内零 Python 业务代码，仅维护声明式 YAML Playbook 与 Node/TS 编排逻辑。 | 
| **AD-06** | **主机中枢优先，`server-agent` 工作负载化** | 将物理/虚拟主机提升为一等资产（SSH CA、Host Key Pinning、分组/标签、WebSSH、SFTP、审计、Ansible 自动化）；`server-agent`（sing-box 代理角色）成为主机上可按需启用、替换与重建的标准工作负载。 | 

## 2. 系统拓扑与容器编排

自托管部署收敛为单一 `docker-compose.yaml`，包含两个必选服务和一个按需启用的自动化服务：

| 服务名 | 基础镜像 / 构建 | 职责 | 启停策略 | 
| ----- | ----- | ----- | ----- | 
| **`db`** | `postgres:19-alpine` | 唯一状态存储：业务数据、SSH 资产与 CA、审计日志、`pg-boss` 任务队列与事件流 | 默认必选 | 
| **`app`** | `node:26-alpine`（Nitro `node-server`） | React 19 UI + oRPC API + Agent WS v2 + `NodeSshEngine`（WebSSH/SFTP）+ `pg-boss` 维护调度 + 启动时 `AUTO_MIGRATE=true` | 默认必选 | 
| **`ansible-worker`** | `python:3.12-alpine` + `ansible-core` + `ansible-runner` + `openssh-client` + 社区 Collections | 消费 `pg-boss` 中的自动化作业，在内存 `tmpfs` 中生成动态清单与 15 分钟短期 SSH CA 证书，执行 Playbook 并回写结构化 JSON 事件 | `profiles: ["automation"]`（可选） | 

### 自托管自动迁移与持续更新契约

* **镜像内嵌迁移**：将 `app/drizzle/` 与轻量迁移脚本打包进生产 `Dockerfile` 的 `runner` 阶段。容器启动前若 `AUTO_MIGRATE=true`（默认开启），获取 PostgreSQL Advisory Lock（防止多副本并发竞争）并幂等执行 Drizzle 迁移，随后启动 Node 服务。

* **持续更新方式**：配合现有 `.github/workflows/docker.yml` 推送 `ghcr.io/keiko233/blossom` 镜像，支持三种开箱即用的无手工更新路线：

  * GitHub Actions CD（推送镜像后 SSH / Tailscale 触发 `docker compose pull && up -d` 并探活 `/api/health`）；

  * 自托管 PaaS（如 Dokploy / Coolify）对接 GitHub Webhook 自动拉取与回滚；

  * 容器拉取更新器（Docker 使用 `freshdock` 或 `WUD`，Podman 使用原生 Quadlet `podman-auto-update.timer`；**不推荐使用已于 2025 年 12 月归档且不兼容 Docker 29+ 的 `containrrr/watchtower`**）。

## 3. 代码精简与保留清单（Phase 1 边界）

### 精确移除清单

* **Serverless 配置与类型**：`app/wrangler.jsonc`、`app/vercel.json`、`app/src/types/cloudflare-workers.d.ts`。

* **Vite 与脚本**：`app/vite.config.ts` 中的 `DEPLOY_TARGETS`、`@cloudflare/vite-plugin` 及 9 组 `.cloudflare.ts`/`.node.ts` 条件别名；`app/package.json` 中的 `build:cloudflare`、`build:vercel`、`@cloudflare/vite-plugin`、`wrangler`、`worker-mailer`、`@neondatabase/serverless`。

* **Cloudflare 双轨源码与测试**：`app/src/durable-objects/*`、`database-connection.cloudflare.ts`、`realtime-hub.cloudflare.ts`、`pty-relay.cloudflare.ts`、`admin-metrics-relay.cloudflare.ts`、`admin-ssh-pty-relay.cloudflare.ts`、`agent-tunnel-relay.cloudflare.ts`、`email-transport.cloudflare.ts` 及其对应 `*.cloudflare.test.ts`。

* **SSH Gateway 相关**：`crates/blossom-ssh-gateway/`、`app/src/lib/ssh-engine.gateway.ts`、`ssh-gateway-auth.ts`、`ssh-gateway-route.ts`、`app/src/query/ssh-gateways.ts`、`ssh_gateway` 数据库表及相关环境变量 `SSH_GATEWAY_URL`。

### 严格保留清单

* `app/src/lib/dns-providers/cloudflare.ts`（ACME DNS-01 证书签发）。

* `app/src/lib/client-ip.ts` 中的 `CF-Connecting-IP` 解析（自托管前置 Cloudflare CDN 时必需）。

* `crates/blossom-local-bridge`（零中转 `browser_direct` 模式）与 `crates/blossom-ssh-tunnel`（`jump_agent` 隧道模式，抽离原 gateway 中的 SSRF 校验并独立维护）。

* `app/src/routes/api/maintenance/*`（作为手动触发与外部监控兜底接口保留）。

## 4. 数据模型演进（零破坏平滑升级为 Host-First）

为避免重写 `node`、`certificate`、`server_traffic` 等数十张业务表的外键关系，采用原地演进（In-place Evolution）策略：保留现有 `server.id` 作为主机全局唯一主键，将其语义扩展为一等 `Host`，把代理能力标记为可选工作负载。

### 现有表演进

* **`server`（逻辑概念升级为 `Host`）**：

  * 新增 `proxyEnabled: boolean`（默认 `true` 以平滑兼容存量数据；纯 SSH 纳管新机可设为 `false`）；

  * 新增 `tags: text[]`、`osFacts: jsonb`（缓存 Ansible 采集的发行版/内核/CPU/内存/网卡摘要）；

  * 允许 `address` 在纯 SSH 主机场景下默认同步 `sshHost`。

* **`server_ssh_profile`**：保持 1:1 关联，移除 `gateway` 相关枚举，保留 `direct`、`browser_direct`、`jump_agent`、`jump_ssh`。

### 新增核心表

* **`host_group` & `host_group_member`**：支持主机按地区、供应商、环境或角色多维分组，直接映射为 Ansible Inventory 的 `[group]`。

* **`automation_playbook`**：管理内置 Playbook 模板与用户关联的外部 Git 仓库 Playbook（记录 `slug`、`sourceType: "builtin" | "git"`、`repoUrl`、`path`、`defaultVarsSchema`、`requiresStepUp`）。

* **`automation_job`**：一次批量自动化执行记录（`id`、`playbookId`、`targetFilter`、`mode: "check" | "apply"`、`serial`、`extraVarsJson`（禁存明文凭据）、`status`、`createdByUserId`、`startedAt`、`completedAt`）。

* **`automation_job_host`**：每台主机在本次 Job 中的聚合状态（`queued` / `running` / `ok` / `changed` / `failed` / `unreachable` / `skipped` + `statsJson`），支撑「主机状态矩阵」与「一键仅重跑失败主机」。

* **`automation_job_event`**：`ansible-runner` 吐出的结构化任务事件流与 ANSI 输出片段（按保留周期由 `pg-boss` 定期清理）。

* **`automation_schedule`**：定时自动化规则（Cron 表达式、目标分组、Playbook、启用状态，底层注册到 `pg-boss`）。

## 5. `ansible-worker` 执行协议与安全边界

### 零落盘凭据与防 MITM 机制

每次 `ansible-worker` 从 `pg-boss` 领取一个 `automation_job` 后，执行严格的隔离流程：

1. **创建独立内存工作区**：在挂载的 `tmpfs`（如 `/run/blossom-worker/jobs/<jobId>`，权限 `0700`）下初始化 `ansible-runner` 目录结构。

2. **动态生成 Inventory 与 `known_hosts`**：直接从 PostgreSQL 读取目标主机、`host_group`、变量及 `jump_ssh` 跳板配置，生成 `inventory.json`；同时将 Blossom 数据库中锁定的 `pinnedHostKeys` 导出为 `known_hosts`，开启 `StrictHostKeyChecking=yes`（仅在 `reinstall-os` 重装完成后的显式刷新阶段允许受控更新主机指纹）。

3. **签发 15 分钟短期 SSH CA 证书**：调用内部签名模块使用 `ssh_ca_key` 为本次 Job 签发仅包含目标主机 `principals`、有效期 15 分钟的 Ed25519 用户证书写入 `tmpfs`（`0600`）；对尚未接入 CA 的静态密钥主机，通过独立临时 `ssh-agent` 进程在内存中注入签名，**不向宿主机磁盘写入任何长期私钥**。

4. **受控注入一次性业务凭据**：执行 `deploy-blossom-agent` 时，后端按主机实时签发 15 分钟 TTL 的 `enrollmentGrant`，仅写入 `tmpfs` 内的受保护变量文件，Playbook 中对应 Task 强制声明 `no_log: true`。

5. **结构化实时流回传**：Worker 解析 `ansible-runner` 的结构化事件并批量写入 `automation_job_event` / 更新 `automation_job_host`，通过 PostgreSQL `LISTEN/NOTIFY` 通知 `app` 的 SSE 端点实时推送至 React 前端。

6. **彻底销毁**：任务结束（无论成功、失败或取消）立即 `rm -rf` 销毁 `tmpfs` 工作区并终止临时 `ssh-agent`。

### 内置标准 Playbook 目录（复用社区生态）

| Playbook | 复用生态 | 核心职责与安全护栏 | 
| ----- | ----- | ----- | 
| **`reinstall-os.yml`** | `bin456789/reinstall` | 表单选择 Debian 12/13 或 Alpine，自动保留原静态 IP/网关并注入 SSH 公钥；强制 Step-up 认证 + 二次确认；重装重启后自动等待 SSH 恢复并刷新 `pinnedHostKeys` | 
| **`onboard-ssh.yml`** | `ansible.builtin` | 批量替代手搓 shell：幂等创建 `blossom-ops`、配置 `TrustedUserCAKeys` 与 `AuthorizedPrincipalsFile`、`visudo -cf` 校验并上报 Host Keys | 
| **`baseline-hardening.yml`** | `devsec.hardening` + `ansible.posix` | 一键套用社区 CIS/DevSec 加固（自动覆写 `net.ipv4.ip_forward: 1`）、BBR/fq `sysctl`、`unattended-upgrades`、`journald` 限额；支持 `--check --diff` 预演 | 
| **`os-upgrade-reboot.yml`** | `apt` / `apk` + `reboot` | 按 UI 指定的灰度比例（`serial`）分批打安全补丁并滚动重启，每批完成连通性校验后再进入下一批 | 
| **`deploy-blossom-agent.yml`** | `geerlingguy.docker` + Blossom 安装契约 | 自动安装/校验 Docker，拉起 `ghcr.io/keiko233/blossom/server-agent` 并使用 `enrollmentGrant` 完成 OAuth `enroll`（或 `replace` 替换） | 

## 6. UI/UX 信息架构重组

管理后台导航重构为三个职责清晰的顶层工作区：

1. **Hosts（SSH 主机中枢）**：左侧分组/标签树 + 主机列表；支持 CSV 批量导入与一键纳管、多标签 WebSSH 终端、SFTP 文件管理、SSH CA 与密钥库、审计日志。

2. **Automation（自动化中心）**：模板库（内置 + Git 同步）、批量执行向导（选目标 → 填参数 → 勾选 Dry-run `--check --diff` → 设置并发/灰度）、实时「主机 × Task」状态矩阵、原始 ANSI 日志抽屉、一键重试失败主机、定时任务管理。

3. **Proxy（Blossom 代理控制面）**：仅聚焦 `proxyEnabled = true` 的主机，完整保留节点配置、订阅分发、规则集、ACME 证书与流量配额；在主机详情页提供一键「重装并恢复代理」串联操作（`reinstall-os` → `baseline-hardening` → `deploy-blossom-agent`）。

## 7. 迁移与演进路线图（Migration Roadmap）

| 阶段 | 名称 | 核心目标与交付物 | 退出验收标准（Exit Criteria） | 
| ----- | ----- | ----- | ----- | 
| **Phase 0** | **文档定稿与分支基线** | 落盘本 Spec 至 `docs/spec/`，冻结 Serverless 新特性，确认现有测试基线 | Spec 评审通过；确认保留清单无遗漏 | 
| **Phase 1** | **去 Serverless 化与纯 Node 自托管底座** | 5 个原子提交：移除 CF/Vercel 适配 → 统一 `pg` → 移除 `blossom-ssh-gateway`（保留 `blossom-ssh-tunnel` SSRF）→ 引入 `pg-boss` 接管 4 项周期维护 → `Dockerfile` 内置 `AUTO_MIGRATE=true` 与精简 `docker-compose.yaml` | `pnpm build` / `pnpm typecheck` / `pnpm test` 与 `cargo test` 全绿；`docker compose up -d` 零手工迁移一键拉起 | 
| **Phase 2** | **SSH 主机中枢（Host-First IA 重构）** | 新增 `host_group` / `tags` / `proxyEnabled`；重构后台顶层导航为 Hosts / Proxy；上线主机分组树、CSV 批量导入 Onboarding、统一 SSH CA 视图 | 可在完全不启用 `server-agent` 的情况下批量纳管纯 VPS 主机并使用 WebSSH/SFTP/审计 | 
| **Phase 3** | **独立 `ansible-worker` 与 Automation UI** | 新增 `worker/` 容器与 `automation_*` 表；打通 `pg-boss` 队列 + `tmpfs` 动态清单/短期 CA 证书 + `ansible-runner` 事件流；上线 Automation 工作区与前 4 个内置 Playbook（重装、纳管、基线、滚动升级） | Web UI 完成「选组 → `--check --diff` 预演 → 并发执行 → 矩阵追踪 → 重试失败主机」闭环；零 Python 业务代码侵入 `app` | 
| **Phase 4** | **`server-agent` 工作负载化与旧脚本退役** | 上线 `deploy-blossom-agent.yml` 与一键「重装并恢复代理」串联流；逐步下线旧 `ssh-hardening.ts` / `ssh-firewall.ts` 中的跨发行版 shell 拼接代码 | 新购空 VPS 从重装到代理上线全程在 Blossom UI 一键完成；存量机重装后原节点与流量配额自动恢复 | 
