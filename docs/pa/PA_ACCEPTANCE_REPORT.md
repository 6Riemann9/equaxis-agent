# Equaxis PA 移动端与多机舰队升级验收报告

**分支**：`feat/pa-desktop-mobile-fleet` · **日期**：2026-12-14 · **自动化验证基线**：M0–M5 历史验收基线（含桌面/PWA/Android 本地自动化回归与 Debug APK 构建；公网 TLS `wss://`、真机蜂窝网与线上 Worker 压测待实机补录）

> **后续演进注记（2026-12-20，PR #277）**：本报告记录 M0–M5 阶段的历史验收基线。PR #277 已移除 Flutter 移动端未接入原生 WebRTC 依赖的空壳封装，移动端统一走加密 WSS 中继通道（含 `DefaultPaTransportClient` 重连加固与 `StreamSeqDeduplicator` 断线流序号去重），并新增只读工作区文件树/代码预览（`FilesScreen`）与未暂存/已暂存 Diff 审查（`DiffScreen`）；桌面端 `PaRtcBridge` 与浏览器 PWA 可选 WebRTC DataChannel 保持不变。

---

## 1. 交付批次与提交记录

| 批次 | 提交 | 核心交付 |
|---|---|---|
| M0 | `82b9855` | 对齐 [PA_LATENCY_RESEARCH.md](./PA_LATENCY_RESEARCH.md) 与 [PA_MOBILE_DEVELOPMENT.md](./PA_MOBILE_DEVELOPMENT.md) |
| M1 | `a1c86f6` | 协议能力协商、`immediateFirstText` 首字直发聚合、本地与 Cloudflare Worker 6 位配对码 / 单设备 `deviceToken` / `device_revoke` / 定向 `rtc_signal` |
| M2 | `e5e5564` | 桌面 `DispatchDedupLedger` 与 `SessionStreamRingBuffer`、`dispatch_ack`/`turn_bound` 提前绑定、`RemoteControlTab.tsx` 零手填设置页、隔离测试修复与 3s 项目注册缓存 |
| M3 | `cc42320` | 桌面真实候选预热池 `DesktopPrewarmManager`、PWA 版本化 `/app.css` `/app.js` 与 `/sw.js`（三主题、`#pair=`、`outbox`、`turn_bound`、新对话错误原地重试、IME 护栏）、`remote-control-i18n.ts` 首屏减重 |
| M4 | `783a2ad` | 新增独立 `mobile/` Flutter Android 客户端（三主题、`EquaxisMark`、6 位码/`#pair=` 配对、本地秒开缓存、流式与审批、`DiffScreen`、`app-debug.apk` 构建） |
| M5 | 历史 M5 批次（后续 PR #277 收口移动端） | 桌面端与 PWA 可选认证 WebRTC DataChannel（`PaRtcBridge` + 渲染层动态懒加载 `pa-rtc-host.ts` + PWA 2.5s 回退）；历史 M5 草案中的 Flutter 移动端 WebRTC 空壳封装已于 PR #277 移除，移动端专注加密 WSS 中继 |

---

## 2. 本轮自动化实测结果（全部串行执行且退出码为 0）

| 检查域 | 执行命令 | 实测结果 |
|---|---|---|
| 全仓静态门禁 | `npm run check` | 通过（10 项门禁全绿：类型、架构边界、spawn、Pi 锁版本、错误可见性、`<=1500` 行限制、扩展命令、`i18n-ratchet --strict`、`a11y-icon-buttons`、`docs-drift`） |
| PA M1/M2 协议与配对 | `node --test tests/pa-pairing-and-protocol-v1.test.mjs` | 3/3 通过 |
| Relay / 热池 / PWA & SW | `node --test tests/pa-relay-and-warm-pool.test.mjs` | 8/8 通过（含 M3 版本化资源、三主题、`/sw.js` 排除 `/ws/` `/api/` `/healthz` 及 WebRTC 断言） |
| Cloudflare Worker 类型 | `npm --prefix relay run typecheck` | 退出码 0 |
| 桌面 TypeScript & ESLint | `npm --prefix desktop run typecheck` / `npm --prefix desktop run lint` | 退出码 0，0 错误 0 警告 |
| 桌面生产构建 | `npm --prefix desktop run build` | 主进程/Preload + Vite 2401 模块渲染构建成功；`index` 主包 `386.40 kB`（gzip `118.75 kB < 250 kB`）、`translations` `265.98 kB` |
| 桌面产物与首屏门禁 | `node --test desktop/tests/bundle-size.test.mjs` | 3/3 通过（首屏预加载 JS 严格 `< 1,000,000 B`、`SettingsModal` `< 120 KB`、JS chunk `< 80`） |
| 桌面 RPC 一致性 | `node --test desktop/tests/rpc-registry.test.mjs` | 5/5 通过 |
| 桌面双语与无障碍检查 | `node --test desktop/tests/i18n-parity.test.mjs` | 6/6 通过 |
| 桌面 PA Fleet 端到端单测 | `node --test desktop/tests/pa-fleet-manager.test.mjs` | 6/6 通过（含 M2 可靠派单/配对撤销、M3 预热命中/隐空/断连清理、M5 `PaRtcBridge` 安全校验与去重） |
| Mobile 静态分析与测试 | `flutter analyze` / `flutter test`（于 `mobile/`） | M5 历史阶段为 7/7 通过；PR #277 移除移动端 WebRTC 空壳并扩充 WSS 重连/去重与文件/Diff 测试后，当前测试集覆盖 `pa_protocol_and_controller_test.dart`、`pa_regression_test.dart`、`wss_transport_and_dedup_test.dart`、`files_and_diff_test.dart` 与 `widget_test.dart`（公网 TLS `wss://` 真机实测待签收） |
| Android Debug APK 构建 | `flutter build apk --debug`（于 `mobile/`） | 构建通过（37.9s），产出 `mobile/build/app/outputs/flutter-apk/app-debug.apk`（`191,533,959 B`） |

### 实测资源字节规模（PWA）
- `GET /`（HTML 壳）：**11,360 B**（严格 `< 72 KiB`）
- `GET /app.css?v=pa-v3-20261214`：**20,055 B**（含 `obsidian` / `celadon` / `atelier` 三套主题令牌）
- `GET /app.js?v=pa-v3-20261214`：**69,532 B**
- `GET /sw.js`：**3,221 B**

---

## 3. 安全边界核查结论

1. **凭证与作用域**：不再由扫码链接分发全局 `RELAY_TOKEN`；一次性 `#pair=` 链接及 5 分钟有效 6 位配对码经 4 位核对码人工确认后签发单设备独立 `deviceToken`，`POST /api/devices/revoke` 吊销后即刻关闭 WebSocket 与 WebRTC 会话。
2. **审批与路径**：桌面端与 PWA 可选 WebRTC DataChannel 在 [PaRtcBridge](../../desktop/src/main/pa-fleet/rtc-bridge.ts) 中严格禁止 `resolve_approval` / `approve_action` 直连执行，强制保留 HMAC-WSS 校验链路；Flutter 移动端（`mobile/`）已于 PR #277 移除 WebRTC 空壳封装，全部指令与审批统一经加密 WSS 中继传输。
3. **本机生产配置未受污染**：全流程测试均在独立临时目录隔离运行，未修改用户本机 `~/.equaxis/pa-node.json` 或线上 Cloudflare Worker Secret。

### 3.1 实际测试覆盖与边界说明（WSS / WebRTC / PA Relay）

| 通道 / 组件 | 当前自动化测试覆盖范围（已验证） | 未覆盖边界 / 降级占位实现（待真机或线上实测） |
|---|---|---|
| **Mobile WSS（Flutter 端）** | `mobile/test/*.dart`（`pa_protocol_and_controller_test.dart`、`pa_regression_test.dart`、`wss_transport_and_dedup_test.dart`、`files_and_diff_test.dart`、`widget_test.dart`）基于 `FakePaTransportClient` 及本地测试夹具验证 `PaController`、协议编解码、草稿/待发隔离、`DefaultPaTransportClient` 重连、`StreamSeqDeduplicator` 流序号去重与 `FilesScreen`/`DiffScreen` 交互；真实环回 `ws://127.0.0.1` 配对/派单/恢复/HMAC 审批与安全硬化已在 Node 集成测试（`tests/pa-pairing-and-protocol-v1.test.mjs`、`tests/pa-relay-and-warm-pool.test.mjs`、`tests/pa-relay-security-hardening.test.mjs`、`tests/pa-relay-security-kernel.test.mjs`、`desktop/tests/pa-fleet-manager.test.mjs`、`desktop/tests/pa-remote-files.test.mjs`、`desktop/tests/pa-relay-web-client.test.mjs`）中通过 `startLocalPaRelay` 验证 | `DefaultPaTransportClient` 在真实 Android 设备经外网 TLS `wss://` 的建连、Wi-Fi/蜂窝切换、杀进程恢复与后台保活**尚未**纳入自动化覆盖 |
| **WebRTC 适配器（Desktop / PWA；Mobile 已移除空壳）** | 桌面端 `PaRtcBridge`（`desktop/src/main/pa-fleet/rtc-bridge.ts`）与渲染层 `pa-rtc-host.ts` 经模拟 IPC 帧与本地中继 `rtc_signal` 验证 `connGen` 校验、只读白名单、审批强制禁直连、`2.5s` 超时回退及序号去重；Flutter 移动端（`mobile/`）已于 PR #277 移除未接入原生实现的 WebRTC 空壳文件，不再宣称支持移动端 WebRTC | 桌面端与浏览器 PWA 之间跨 NAT 的真实 STUN/ICE 打洞与 DataChannel 实网吞吐**尚未**在公网环境下实测；Flutter 移动端当前设计仅使用加密 WSS 中继，未集成原生 WebRTC 插件 |
| **PA Relay（云端 Worker vs 本地环回）** | 本地 Node 环回中继 `src/pa-relay/local-relay.mjs`（`startLocalPaRelay`）已由 Node 端到端测试实跑配对、6 位码限制、设备吊销、派单去重、离线回执与 PWA `/sw.js` | Cloudflare Worker / SQLite Durable Objects 边缘入口（`relay/src/index.ts`）在本地仅执行 `npm --prefix relay run typecheck` 静态类型检查，**未**针对真实 Cloudflare Worker / Durable Objects 运行时执行端到端集成测试 |

---

## 4. 待真机与线上补充验证项

以下项目受限于当前离线构建与本地沙箱环境，尚未生成真实蜂窝网延迟样本，建议部署上线后由真机实测补充：

1. 将已更新的 `relay/` Worker 部署至线上环境（在 `relay/` 执行 `npx wrangler deploy`），并确保真实电脑端运行最新构建的 Equaxis Desktop。
2. 安装 `mobile/build/app/outputs/flutter-apk/app-debug.apk`（未签名 debug 包）至 Android 真机，在 Wi-Fi 与 4G/5G 蜂窝网切换下验证扫码 / 6 位码接入、锁屏重连补齐、中文拼音输入法及 360/412dp 字体缩放表现。
3. 按 [PA_MOBILE_DEVELOPMENT.md](./PA_MOBILE_DEVELOPMENT.md) §8 记录真机 P50/P95 分段延迟与三端对比截图。
