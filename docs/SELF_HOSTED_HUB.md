# Equaxis 自托管 Hub Daemon 部署与使用指南

> 关联路线图：Milestone 5（自托管后台持久化部署）· 架构调研 P2（可选 Detached 本地 Hub Daemon）

Equaxis Hub Daemon (`src/hub-daemon.mjs` + `scripts/hub-daemon.mjs`) 是一个可选的轻量级本地常驻控制面守护进程，用于在桌面客户端关窗/合盖或 CLI 会话断开后保留后台会话与待处理状态（`Detach / Reattach`），并提供面向 Docker Compose 与 systemd 的持久化自托管部署模板。

---

## 一、核心能力与状态文件布局

默认状态目录位于 `~/.equaxis/hub`（可通过 `--state-dir` 或环境变量 `EQUAXIS_HUB_STATE_DIR` 覆盖）：

| 文件 | 作用与生命周期 | 权限与安全约束 |
|---|---|---|
| `hub.pid` | 记录当前存活守护进程 PID，正常 `stop` 时自动清理 | `0o600`（POSIX） |
| `hub.lock` | 排他锁（`wx` 原子创建），防止双实例并发启动；自动检测并安全回收已退出/僵死 PID 遗留锁 | `0o600`（POSIX），释放时核对 `lockToken` 归属 |
| `hub.state.json` | 原子写入（临时文件 + `rename`）守护进程状态：`pid`、`host`、`port`、`startedAt`、`activeClients`、`detachedSessions`、`version` | 不存储任何 Token 或明文密钥 |
| `hub.token` | 首次启动自动生成的 32 字节（64 位 hex）随机高熵控制面凭据 | POSIX 强制 `0o600`，严禁写入日志或 URL query |
| `hub.log` | 带字节上限自动轮转/截断的运行日志（默认单文件 `1 MiB`，最多保留 3 份归档 `hub.log.1..3`） | 落盘前自动对高置信凭据与当前 `hub.token` 脱敏 |

---

## 二、本地 Detached 模式用法（CLI 与 Detach / Reattach 闭环）

### 1. 启动、查询与停止

```bash
# 1. 启动后台 detached Hub Daemon（默认绑定 127.0.0.1:30142）
node scripts/hub-daemon.mjs start

# 指定自定义状态目录、临时端口或 JSON 输出
node scripts/hub-daemon.mjs start --state-dir ~/.equaxis/hub --port 30142 --json

# 2. 查询运行状态、活跃客户端与已保留的 detached 会话
node scripts/hub-daemon.mjs status --json

# 3. 优雅停止后台守护进程并清理 hub.pid / hub.lock
node scripts/hub-daemon.mjs stop --json
```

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

## 三、HTTP 控制面探针契约

控制面默认严格监听 `127.0.0.1:30142`：

| 路径 | 方法 | 鉴权要求 | 说明 |
|---|---|---|---|
| `/healthz` | `GET` / `HEAD` | 公开只读（仅校验 loopback `Host`） | 返回非敏感健康与计数状态（`ok`、`status`、`service`、`version`、`pid`、`host`、`port`、`startedAt`、`uptimeMs`、`activeClientCount`、`detachedSessionCount`） |
| `/status` | `GET` | 必须携带 `X-Equaxis-Token` | 返回完整状态（含 `activeClients` 与 `detachedSessions`） |
| `/attach` | `POST` | 必须携带 `X-Equaxis-Token` + `application/json` | 登记/刷新接入客户端并返回 `restoredSessions` |
| `/detach` | `POST` | 必须携带 `X-Equaxis-Token` + `application/json` | 注销指定客户端并将 `sessions` 合并保存至 `detachedSessions` |
| `/stop` | `POST` | 必须携带 `X-Equaxis-Token` + `application/json` | 触发守护进程优雅退出并释放锁与 PID 文件 |

> 注意：禁止通过 `?token=...` URL Query 传参，服务端会直接拒绝此类请求以防代理/历史记录泄露凭据。

---

## 四、自托管部署模板

仓库 `deploy/` 目录提供开箱即用的容器与系统服务模板：

### 1. Docker Compose 部署（推荐）

- 镜像文件：[deploy/Dockerfile.hub](../deploy/Dockerfile.hub)（基于轻量 `node:24-alpine`、专用非 root 用户 `equaxis`、内置 Node `fetch` `HEALTHCHECK`）。
- 编排文件：[deploy/docker-compose.yml](../deploy/docker-compose.yml)。

启动与运维命令：

```bash
# 在仓库 deploy/ 目录下构建并后台启动（默认仅映射宿主机 127.0.0.1:30142）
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

若以普通用户级服务运行（无需 root）：可将单元文件中的 `User=`/`Group=` 移除，将 `StateDirectory` 与 `--state-dir` 调整为 `%h/.equaxis/hub`，放入 `~/.config/systemd/user/equaxis-hub.service` 后执行 `systemctl --user enable --now equaxis-hub.service`。

---

## 五、安全基线（Fail-Closed）

1. **禁止默认监听 `0.0.0.0`**：`createHubDaemonManager` 默认严格绑定 `host = "127.0.0.1"`；任何非 loopback 绑定地址在未显式传入 `allowNonLoopback: true`（或容器内有效 `--container-bridge`）时均直接拒绝启动。
2. **DNS Rebinding 与跨站拦截**：所有 HTTP 控制面路由（包含 `/healthz`）均强制校验 `Host` 头仅限 `127.0.0.1`、`localhost`、`[::1]`，并拒绝 `Origin: null`、非回环 `Origin` 与 `Sec-Fetch-Site: cross-site`。
3. **高熵凭据最小权限隔离**：`hub.token` 为 `crypto.randomBytes(32).toString("hex")`，POSIX 下强制 `0o600` 权限，并通过 `timingSafeEqual`（SHA-256 定长摘要）校验 `X-Equaxis-Token`；Token 永不写入 `hub.state.json`、`hub.log` 与 URL query。
4. **零硬编码凭据部署**：`deploy/Dockerfile.hub`、`deploy/docker-compose.yml` 与 `deploy/equaxis-hub.service` 不包含任何默认密码或静态 Token；systemd 模板启用 `Restart=on-failure`、`NoNewPrivileges=true`、`ProtectSystem=strict`、`ProtectHome=true`、`PrivateTmp=true`、`CapabilityBoundingSet=` 与 `UMask=0077`。
5. **僵死锁原子回收**：`hub.lock` 采用原子 `rename` 抢占过期锁并在释放时比对 `lockToken`，防止多进程竞态误删活锁。
