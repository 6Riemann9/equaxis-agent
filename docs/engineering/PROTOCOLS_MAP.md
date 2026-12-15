# Equaxis 跨进程通信协议全景图（Protocols Map）

> 配套文档：[ARCHITECTURE.md](../ARCHITECTURE.md) · [RUNTIME_STATE_AND_ENV.md](./RUNTIME_STATE_AND_ENV.md) · [DEV_PITFALLS.md](./DEV_PITFALLS.md) · [GLOSSARY.md](../../GLOSSARY.md)

Equaxis 在一次完整工作流中可能同时运行 6 套本地或广域通信协议。新增事件、调超时或排查跨进程假死时，先对照这份总表确认每条链路的传输方式、鉴权边界、背压与重连恢复语义。

---

## 一、六套协议拓扑总览

```text
[Flutter Mobile / PA PWA]
      │  (5) PA v2 WSS (/ws/client) + 可选认证 WebRTC DataChannel（审批强禁直连）
      ▼
[PA Relay (Cloudflare Worker / Local Relay)]
      │  (5) Node 出站 WSS (/ws/node)
      ▼
[Equaxis Desktop Renderer (React)]
      │  (1) Electron IPC / Desktop Bridge HTTP+WS (:30142, 单调游标)
      │      + (6c) equaxis-sandbox:// MCP App iframe (nonce postMessage)
      ▼
[Equaxis Desktop Main / CLI]
   ├──(2)──► [Hub Daemon (:30143, X-Equaxis-Token, /events 游标缓冲)]
   ├──(3)──► [equaxis-native (Rust stdio NDJSON-RPC, 24 线程池 + 4 快路径)]
   ├──(4)──► [Pi Kernel (--mode rpc stdio + equaxis.event:v1: 状态信封)]
   └──(6a/b)► [外部 IDE (双向 ACP) / 外部工具服务端 (MCP 2024-11-05 stdio)]
```

---

## 二、协议明细对比表

| 编号 | 协议与链路 | 传输载体与源码单源 | 鉴权与安全边界 | 关键超时 / 容量预算 | 断线恢复与防重放 |
| --- | --- | --- | --- | --- | --- |
| **1** | **Desktop IPC & Bridge**<br>Renderer ↔ Main | Electron IPC + `127.0.0.1:30142` HTTP/WS<br>`desktop/src/shared/rpc/registry.ts`、`desktop/src/main/bridge-server.ts` | 随机启动 Token、严格 `Host` 防 DNS Rebinding、`Content-Type` 校验、`isDesktopRpcMethod()` 运行期白名单 | 14 个 RPC 领域；WS 广播单调游标 | WS `resume` 按游标增量补发；缺口超出窗口发 `agent.cursor_gap` 触发全量快照刷新 |
| **2** | **Hub Daemon 控制面**<br>Desktop/CLI ↔ Hub | `127.0.0.1:30143`（容器模板 `30142`）HTTP JSON<br>`src/hub-daemon/`、`desktop/src/main/hub-daemon-client.ts` | `X-Equaxis-Token` 请求头（`SHA-256 + timingSafeEqual`）；严禁 `?token=` Query（返回 `400`）；跨站 CSRF 与 `Host` 校验 | 控制面请求体 `64 KiB`（Prompt/Swarm `16 MiB`）；事件环形缓冲 `2,000` 条；`/sessions/ensure` 客户端 `60s` > 服务端 `45s` | `Detach / Reattach` 关窗保活；`/events?since=` 增量拉取；轮询空闲自适应退避 |
| **3** | **Native Engine RPC**<br>Node ↔ `equaxis-native` | `stdio` 逐行 NDJSON-RPC（零网络端口）<br>`crates/equaxis-native/src/main.rs`、`desktop/src/main/native-client.ts` | 仅父子进程 `stdio` 管道；Rust 侧 `path_guard.rs` 路径牢笼 + 叶节点 `symlink_metadata` 防穿透 | 有界线程池 `24 workers / 256 queue`；单文件快照 `50 MiB`、diff 截断 `1 / 8 MiB`；Node 侧 stdout 缓冲设上限 | `health.ping` / `pty.write` / `pty.resize` / `sandbox.kill` 走独立快路径不排队；退出追踪子孙 PID 零残留 |
| **4** | **Pi Kernel RPC & 协议信封**<br>Host/Hub ↔ Pi `1.8.0` | `stdio` JSON-RPC (`--mode rpc`) + `equaxis.event:v1:` 状态信封<br>`#protocol/approval-events`、`#protocol/workspace-events`、`desktop/src/main/pi-rpc-adapter.ts` | 子进程经 `#sandbox/spawn-managed` 派生；`PI_*` 环境变量清洗；`equaxis.event:v1:` 在 TUI/正文隐藏渲染 | 冷启动 `waitForPiRpcReady` 默认 `45s`；单条协议状态上限 `64 KiB`；审批 `webQueue` 默认 `60s` | 必须握完手再发 `set_model` / `prompt`；以 `agent_settled` 为权威结束态；`ask_user` 与 `stagedApproval` 彻底隔离 |
| **5** | **PA v2 异地远控**<br>PWA/Mobile ↔ Relay ↔ Node | WSS（`/ws/client` + `/ws/node`）为主 + 可选 WebRTC DataChannel<br>`src/pa-relay/protocol.mjs`、`relay/src/index.ts`、`desktop/src/main/pa-fleet/`、`mobile/lib/transport/` | 一次性 `#pair=` / 5 分钟 6 位 `pairCode`（错 5 次作废）+ 4 位人工核验签发单设备 `deviceToken`；`device_revoke` 即刻断连；审批走 HMAC-SHA256 签名（10 分钟 TTL），**强禁走 WebRTC 直连** | 单帧上限 `512 KiB`；正文首字直发后 `35ms` 合并；WebRTC 建连超时 `2.5s` 静默回退 WSS；`DispatchDedupLedger` 保留 `24h` | `cmdId` 派单幂等（`dispatch_ack` → `turn_bound`）；`streamId` + 单调 `seq` + `resume_session` 补帧；`connGen` 防旧连接回调关新连接 |
| **6** | **外部互操作（ACP / MCP / MCP Apps）** | **6a** 双向 ACP (`src/acp/acp-server.mjs`)<br>**6b** MCP `2024-11-05` stdio (`src/mcp-server.mjs`)<br>**6c** `equaxis-sandbox://` iframe (`desktop/src/main/mcp-sandbox-protocol.ts`) | ACP 接入统一 `#protocol/path-safety` & `#protocol/permission`；MCP 未 `initialize` 前拒调（`-32002`）且受 4 级 `connectorPolicies` 约束；MCP Apps 限制 `sandbox="allow-scripts"` + 严格 CSP + `512 KB` + 随机 `nonce` `postMessage` + HTML 多轮实体清洗 | MCP Apps 载荷 `<= 512 KB`；Hooks 生命周期 `500–60,000 ms` 强制进程树强杀 | MCP 工具结果经 `prompt-injection` 守卫剥离隐写与 BiDi 混淆后进入模型上下文 |

---

## 三、关键超时嵌套约束（改任一值先查上下游）

调超时绝不能破坏「外层调用预算 > 内层执行预算」的不变量，否则客户端提前超时断连会在服务端留下孤儿会话或误报 504：

1. **Hub 会话拉起链路**：`HubDaemonClient /sessions/ensure`（`60,000 ms`） **`>`** 服务端 `waitForPiRpcReady`（`45,000 ms`）。
2. **审批交互与队列**：Harness `reliability.timeoutMs`（`120,000 ms`） **`>`** Desktop `webQueue.timeoutMs`（`60,000 ms`）；PA 远端审批 HMAC 签名默认 TTL `600,000 ms`（10 分钟）。
3. **PA WebRTC 降级**：WebRTC 打洞预算 `2,500 ms` 远小于用户可容忍首字等待，且 WSS 中继通道在建连同时即立即可用，绝不阻塞首包发送。
4. **Rust Native 快路径**：`sandbox.kill` 与 `pty.write` 旁路有界工作池，确保即使 24 个工作线程被大仓搜索或 Diff 占满，用户点「停止」或敲 `Ctrl+C` 仍能毫秒级送达。
