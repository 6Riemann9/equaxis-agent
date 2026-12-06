# Equaxis 自托管 Hub Daemon 部署与使用指南

> 关联文档：[ARCHITECTURE.md](./ARCHITECTURE.md) · [SANDBOX.md](./SANDBOX.md) · [COMPANION.md](./COMPANION.md) · [SWARM_AND_TODOS.md](./SWARM_AND_TODOS.md) · [CLI_REFERENCE.md](./CLI_REFERENCE.md)

Equaxis Hub Daemon（`src/hub-daemon.mjs` + `scripts/hub-daemon.mjs`，并已拆分为 `src/hub-daemon/` 内聚子模块）是一个可选的轻量级本地常驻控制面守护进程。它不仅支持在桌面客户端关窗/合盖或 CLI 会话断开后保留后台会话与待处理状态（`Detach / Reattach`），还提供面向托管会话（`/sessions*`）、统一审批（`/approvals*`）、事件游标缓冲（`/events`）与 Multi-Agent Swarm 编排（`/swarms*`）的控制面 API，并附带面向 Docker Compose 与 systemd 的持久化自托管部署模板。

---

## 一、核心能力、端口分工与状态文件布局

### 1. 默认端口分工与回退机制

- **本地 CLI / 管理器默认端口**：`DEFAULT_HUB_PORT` 为 **`30143`**（刻意与 Equaxis Desktop Bridge 默认端口 `30142` 错开）。当 `30143` 被占用且未显式指定 `--port` 或 `EQUAXIS_HUB_PORT` 时，守护进程会自动回退至 `--port 0` 分配可用临时回环端口并记录至 `hub.state.json`；若显式传入固定非零端口，则严格校验并在冲突时报错退出。
- **自托管容器与 systemd 模板端口**：[deploy/docker-compose.yml](../deploy/docker-compose.yml)、[deploy/Dockerfile.hub](../deploy/Dockerfile.hub) 与 [deploy/equaxis-hub.service](../deploy/equaxis-hub.service) 中默认显式传入 `--port 30142`（在独立容器或服务端环境中不与本地桌面端冲突），均支持通过 `EQUAXIS_HUB_PORT` 环境变量覆盖。

### 2. 状态文件布局

默认状态目录位于 `~/.equaxis/hub`（可通过 `--state-dir` 或环境变量 `EQUAXIS_HUB_STATE_DIR` 覆盖）：

| 文件 | 作用与生命周期 | 权限与安全约束 |
|---|---|---|
| `hub.pid` | 记录当前存活守护进程 PID，正常 `stop` 时自动清理 | `0o600`（POSIX） |
| `hub.lock` | 排他锁（`wx` 原子创建），防止双实例并发启动；自动检测并安全回收已退出/僵死 PID 遗留锁 | `0o600`（POSIX），释放时核对 `lockToken` 归属 |
| `hub.state.json` | 原子写入（临时文件 + `rename`）守护进程状态：`pid`、`host`、`port`、`startedAt`、`activeClients`、`detachedSessions`、`version` | 不存储任何 Token 或明文密钥 |
| `hub.token` | 首次启动自动生成的 32 字节（64 位 hex）随机高熵控制面凭据 | POSIX 强制 `0o600`，Windows 调用 `tightenWindowsFileAcl`（`icacls /inheritance:r /grant:r <user>:(F)`）收紧 ACL；严禁写入日志或 URL query |
| `hub.log` | 带字节上限自动轮转/截断的运行日志（默认单文件 `1 MiB`，最多保留 3 份归档 `hub.log.1..3`） | 落盘前自动通过 `#protocol/secrets` 对高置信凭据与当前 `hub.token` 脱敏 |

---

## 二、本地 Detached 模式用法（CLI 与 Detach / Reattach 闭环）

### 1. 启动、查询与停止

```bash
# 1. 启动后台 detached Hub Daemon（默认绑定 127.0.0.1:30143，端口占用时自动回落临时端口）
node scripts/hub-daemon.mjs start

# 指定自定义状态目录、固定端口或 JSON 输出
node scripts/hub-daemon.mjs start --state-dir ~/.equaxis/hub --port 30143 --json

# 2. 查询运行状态、活跃客户端与已保留的 detached 会话
node scripts/hub-daemon.mjs status --json

# 3. 优雅停止后台守护进程并清理 hub.pid / hub.lock
node scripts/hub-daemon.mjs stop --json
```

也可直接通过主入口子命令 `equaxis hub <start|stop|status|attach|detach|rotate-log>`（或 `npm run equaxis -- hub status --json`）管理。

### 2. 客户端 Attach / Detach / Reattach 流程（关窗不中断）

1. **客户端接入（`attach`）**：桌面端或 CLI 接入 Hub 控制面并登记客户端信息：
   ```bash
   node scripts/hub-daemon.mjs attach --client-id desktop-win-1 --client-type desktop --label "Main Window" --json
   ```
2. **断开并保留后台会话（`detach`）**：当桌面端关闭窗口或 CLI 暂时离线时，将仍在运行或待处理的会话元数据提交给 Hub Daemon 持久化保留，守护进程保持运行：
   ```bash
   node scripts/hub-daemon.mjs detach --client-id desktop-win-1 \
     --sessions '[{"sessionId":"sess-001","status":"running","pendingState":{"turn":4,"awaitingApproval":false}}]' \
     --json
   ```
3. **重新接入恢复（`reattach`）**：客户端再次调用 `attach` 时，将立即收到 `restoredSessions` 与当前 `detachedSessions` 列表；若希望由当前客户端认领并清空待恢复队列，可追加 `--claim`：
   ```bash
   node scripts/hub-daemon.mjs attach --client-id desktop-win-2 --client-type desktop --json
   ```
4. **手动或按上限轮转日志（`rotate-log`）**：
   ```bash
   node scripts/hub-daemon.mjs rotate-log --max-log-bytes 1048576 --max-log-files 3 --json
   ```

---

## 三、HTTP 控制面探针与路由契约

控制面默认严格监听 `127.0.0.1`（本地默认端口 `30143`），所有受保护接口均要求携带请求头 `X-Equaxis-Token`，JSON 控制面请求体上限 `64 KiB`（Prompt 与 Swarm 发言等载荷上限 `16 MiB`），事件环形缓冲默认保留最新 `2,000` 条脱敏事件：

### 1. 基础探针与生命周期路由

| 路径 | 方法 | 鉴权要求 | 说明 |
|---|---|---|---|
| `/healthz` | `GET` / `HEAD` | 公开只读（仅校验 Host） | 返回非敏感健康与计数状态（`ok`、`status`、`service`、`version`、`pid`、`host`、`port`、`startedAt`、`uptimeMs`、`activeClientCount`、`detachedSessionCount`、`managedSessionCount`、`runningSessionCount`、`pendingApprovalCount`） |
| `/status` | `GET` | 必须携带 `X-Equaxis-Token` | 返回完整状态（含 `activeClients` 与 `detachedSessions`） |
| `/attach` | `POST` | 必须携带 `X-Equaxis-Token` + `application/json` | 登记/刷新接入客户端并返回 `restoredSessions` |
| `/detach` | `POST` | 必须携带 `X-Equaxis-Token` + `application/json` | 注销指定客户端并将 `sessions` 合并保存至 `detachedSessions` |
| `/stop` | `POST` | 必须携带 `X-Equaxis-Token` + `application/json` | 触发守护进程优雅退出并释放锁与 PID 文件 |

### 2. 托管会话、事件缓冲、审批与 Swarm 路由

| 路径分组 | 方法 | 鉴权要求 | 说明 |
|---|---|---|---|
| `/sessions`、`/sessions/events`、`/events` | `GET` | `X-Equaxis-Token` | 列举托管会话、按 `since` / `limit` / `sessionId` 游标增量拉取脱敏事件流 |
| `/sessions/{ensure,prompt,abort,mode,model,thinking,compact,stop}` | `POST` | `X-Equaxis-Token` + `application/json` | 幂等拉起、投递提示词、中断、热切换权限模式/模型/思考档位、压缩与停止后台 Pi RPC 会话 |
| `/approvals`、`/approvals/resolve` | `GET` / `POST` | `X-Equaxis-Token` | 查询并裁决托管会话挂起的高风险工具审批请求 |
| `/swarms`、`/swarms/{overview,status,models,board,worktree/diff}` | `GET` | `X-Equaxis-Token` | 查询 Multi-Agent Swarm 花名册、消息板、可用模型及 Worktree Diff |
| `/swarms/{add,post,wait,model,kill,title,worktree/diff,worktree/merge,usage}` | `POST` | `X-Equaxis-Token` + `application/json` | 调度 Swarm Worker、消息板发言、模型切换、Worktree 合并与用量统计 |

> 注意：禁止通过 `?token=...` 或 `?access_token=...` URL Query 传参，服务端会直接返回 `400` 拒绝此类请求以防代理/历史记录泄露凭据。

---

## 四、自托管部署模板

仓库 `deploy/` 目录提供开箱即用的容器与系统服务模板：

### 1. Docker Compose 部署（推荐）

- 镜像文件：[deploy/Dockerfile.hub](../deploy/Dockerfile.hub)（基于轻量 `node:24-alpine`、专用非 root 用户 `equaxis`、仅打包 `package.json`、`packages/protocol`、`packages/sandbox`、`src/hub-daemon*` 与 `scripts/hub-daemon.mjs`、内置 Node `fetch` `HEALTHCHECK`）。
- 编排文件：[deploy/docker-compose.yml](../deploy/docker-compose.yml)。

启动与运维命令：

```bash
# 在仓库根目录构建并后台启动（默认仅映射宿主机 127.0.0.1:30142）
docker compose -f deploy/docker-compose.yml up -d --build

# 如需自定义宿主机映射端口（仍严格绑定 127.0.0.1）
EQUAXIS_HUB_PORT=31142 docker compose -f deploy/docker-compose.yml up -d

# 查看健康状态与运行日志
docker compose -f deploy/docker-compose.yml ps
docker compose -f deploy/docker-compose.yml logs -f equaxis-hub
```

容器安全设计说明：
- `deploy/docker-compose.yml` 严格采用 `127.0.0.1:${EQUAXIS_HUB_PORT:-30142}:30142` 端口映射，避免 Docker 自动绑定公网 `0.0.0.0`。
- 容器内根文件系统只读（`read_only: true`），仅允许挂载持久化卷 `equaxis-hub-data:/var/lib/equaxis/hub` 与受限 `tmpfs`（`noexec,nosuid,nodev`），并配置 `no-new-privileges:true` 与 `cap_drop: [ALL]`。
- 容器内启动参数 `--container-bridge` 会校验容器隔离标记文件（`/.dockerenv` / `/run/.containerenv`），在普通宿主机上拒绝误用。

### 2. Linux systemd 部署

模板文件：[deploy/equaxis-hub.service](../deploy/equaxis-hub.service)。

```bash
# 1. 创建专用低权系统账号并放置仓库（示例路径 /opt/equaxis-agent）
sudo useradd --system --no-create-home --shell /usr/sbin/nologin equaxis
sudo mkdir -p /opt/equaxis-agent
# 将仓库代码同步至 /opt/equaxis-agent 并确保 equaxis 用户只读可执行

# 2. 安装并启用 systemd 单元
sudo cp deploy/equaxis-hub.service /etc/systemd/system/equaxis-hub.service
sudo systemctl daemon-reload
sudo systemctl enable --now equaxis-hub.service

# 3. 检查状态与日志
sudo systemctl status equaxis-hub.service
sudo journalctl -u equaxis-hub.service -f
```

若以普通用户级服务运行（无需 root）：可将单元文件中的 `User=`/`Group=` 移除，将 `StateDirectory` 与 `--state-dir` 调整为 `%h/.equaxis/hub`，按需修改 `EQUAXIS_HUB_PORT`（如避免与本机桌面端冲突可改为 `30143`），放入 `~/.config/systemd/user/equaxis-hub.service` 后执行 `systemctl --user enable --now equaxis-hub.service`。

---

## 五、安全基线（Fail-Closed）

1. **禁止默认监听 `0.0.0.0`**：`createHubDaemonManager` 默认严格绑定 `host = "127.0.0.1"`；任何非 loopback 绑定地址在未显式传入 `allowNonLoopback: true`（或容器内有效 `--container-bridge`）时均直接拒绝启动。
2. **DNS Rebinding 与跨站拦截**：所有 HTTP 控制面路由（包含 `/healthz`）默认强制校验 `Host` 头仅限 `127.0.0.1`、`localhost`、`[::1]`，并拒绝 `Origin: null`、非回环 `Origin` 与 `Sec-Fetch-Site: cross-site`（容器桥接/显式 `--allow-non-loopback` 仍保持 Host 语法与跨站 CSRF 拦截）。
3. **高熵凭据最小权限隔离**：`hub.token` 为 `crypto.randomBytes(32).toString("hex")`，POSIX 下强制 `0o600` 权限，Windows 下通过 `icacls` 剥离继承权限并收敛为当前用户完全控制；服务端通过 `timingSafeEqual`（SHA-256 定长摘要）校验 `X-Equaxis-Token`，Token 永不写入 `hub.state.json`、`hub.log`、`eventBuffer` 与 URL query。
4. **零硬编码凭据部署**：`deploy/Dockerfile.hub`、`deploy/docker-compose.yml` 与 `deploy/equaxis-hub.service` 不包含任何默认密码或静态 Token；systemd 模板启用 `Restart=on-failure`、`NoNewPrivileges=true`、`ProtectSystem=strict`、`ProtectHome=true`、`PrivateTmp=true`、`CapabilityBoundingSet=` 与 `UMask=0077`。
5. **僵死锁原子回收**：`hub.lock` 采用原子 `rename` 抢占过期锁并在释放时比对 `lockToken`，防止多进程竞态误删活锁。
