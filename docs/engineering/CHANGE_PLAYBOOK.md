# Equaxis 多文件联动改动清单（Change Playbook）

> 配套文档：[GLOSSARY.md](../../GLOSSARY.md) · [DEV_PITFALLS.md](./DEV_PITFALLS.md) · [DESIGN_SYSTEM.md](./DESIGN_SYSTEM.md) · [RUNTIME_STATE_AND_ENV.md](./RUNTIME_STATE_AND_ENV.md)

Equaxis 横跨微内核（`packages/*`）、运行时（`src/`）、Pi 扩展（`.pi/extensions/`）、Electron 桌面端（`desktop/`）、Rust 原生底座（`crates/equaxis-native/`）、PA 中继（`relay/`）与 Flutter 移动端（`mobile/`）。下面 9 类高频改动都涉及多处同步接线，漏改任意一环要么静默失效，要么直接触发 CI 门禁失败。

---

## 1. 新增或修改配置项（`.equaxis/equaxis.json`）

涉及 6 处同步，按顺序改：

1. **默认值树**：在 `src/config/defaults.mjs` 的 `DEFAULT_EQUAXIS_CONFIG` 补充键与默认值。
2. **配置段元数据**：在 `src/config-sections.mjs` 注册该节路径与设置页可编辑元信息。
3. **分层合并**：在 `src/config/merge.mjs` 的 `mergeConfig` 明确对象深合并或数组覆盖规则（防止 `undefined` 覆写清零或丢失安全数组并集）。
4. **运行期校验**：在 `src/config/validate.mjs` 的 `validateEquaxisConfig` 补充类型/范围校验（禁止无界数值或未知键穿透）。
5. **JSON Schema**：同步更新 `.pi/equaxis.schema.json`，确认仓库自身的 `.pi/equaxis.json` 能通过校验。
6. **安全清洗与运行期真实消费（防死配置）**：
   - 在 `src/equaxis-config.mjs` 的 `sanitizeUntrustedProjectLayer` 评估该键是否可能被未受信任仓库滥用（如注入规则、防注入开关、额外命令白名单、可跳出工作区的目录路径），必要时同步剥离；
   - 确认新配置键在运行时有真实消费者，严禁只在 `defaults.mjs` / `config-sections.mjs` 空挂不生效。
7. **若涉及旧字段迁移或组织策略收紧**：在 `src/config-migration.mjs` 处理兼容迁移；若涉及安全开关，在 `src/team-policy-pack.mjs` 的 `STRICTNESS_RANKS` / `TRUE_STRICTER_PATHS` 登记严格度排序。
8. **文档同步与验证**：运行 `npm run docs:gen` 重新生成 `docs/CONFIG_REFERENCE.md`，再跑 `node scripts/check-docs-drift.mjs` 与 `node --test tests/config*.test.mjs`。

---

## 2. 新增 Pi 扩展（`.pi/extensions/*.ts`）

未登记到契约的扩展永远不会加载；漏登记信任白名单会把官方内置扩展误报为不可信风险项。

1. **实现扩展**：新建 `.pi/extensions/<id>.ts`，重型依赖（如 `typescript`、网络爬虫、协议客户端）必须通过 `src/lazy-lifecycle.mjs` 的 `createLazyService` 惰性初始化，严禁注册期同步加载重模块。
2. **契约清单与钩子顺序**：在 `.pi/extensions/contracts.json` 登记 `id`、`entry`、`contractVersion`、`piRange`、`failureMode`（除 `provider` 与 `reliability` 外一律用 `"degrade"`）、`services`、`requires`、`provides`、`promptImpact`，并**核对扩展顺序依赖**（例如 `sandbox` 必须早于 `reliability`，`context-hygiene` 必须早于 `task-todos`，否则跨扩展 `event.details` 字段在运行时恒为 `undefined`）。
   - **Pi 1.8.0 钩子红线**：`before_agent_start` 如需定制提示词应就地修改 `event.systemPromptOptions`，严禁返回旧版 `{ systemPrompt }` 触发 `forceSystemPrompt` 击穿 KV-Cache；`context` 钩子仅作单次临时投影，严禁一次性清零跨步复诵 flag 或写脏持久化闭包；`agent_before_settle` 中 `ctx.signal` 恒为 `undefined`，任何异步调用必须自带内部超时并在 `agent_settled` 清理状态。
3. **Profile 归属**：确认是否纳入 `src/runtime-profiles.mjs`（默认 `full` 会加载全部契约扩展；若为低频专科工具，在工具目录保持默认未激活、经 `tool_search` 按需启用，保护 KV Prefix Cache）。
4. **信任白名单（两处别漏）**：同步把文件名加入 `desktop/src/main/workspace-trust-service.ts` 与 `src/workspace-trust.mjs` 的 `BUILTIN_EXTENSION_NAMES`（注意当前 `src/workspace-trust.mjs` 仅收录 8 项，与桌面端存在历史滞后，改动时保持同步）。
5. **命令防冲突**：若新增 `/command` 斜杠命令，跑 `node scripts/check-extension-commands.mjs` 验证零重名冲突。
6. **验证**：`npm run check` + `node --test tests/extension-compat.test.mjs`。

---

## 3. 新增内置工具（Agent Tool）

漏登记策略注册表会导致只读工具被误判成未注册中危工具，进而频繁弹窗或被 `dontAsk` 拒批。

1. **策略分类与防注入白名单（三处同步）**：
   - 在 `src/policy.mjs` 的 `TOOL_CLASSIFIER_REGISTRY` 显式登记工具名、`risk` 与 `sideEffect`；
   - 若属于只读工具且允许 Plan Mode 使用，同步确认 `packages/protocol/permission.mjs` 的 `PLAN_READ_ONLY_TOOLS` 与 `src/tool-scheduler.mjs` 的只读集合（未声明 `readOnly` 的工具默认按串行写安全处理）；
   - 若属于本地可信内置工具（非外部网页/第三方不可信内容），同步加入 `packages/protocol/prompt-injection.mjs` 的 `TRUSTED_LOCAL_TOOLS`，防止默认 `mode: "block"` 下误杀工具返回。
2. **单通执行契约**：经由 `src/tool-contract.mjs` 的 `wrapToolExecution`（`singlePass: true`）接入，不绕过 5 阶段管道。
3. **工具目录与懒加载**：核对 `src/tool-catalog.mjs` 与 `.pi/extensions/tool-catalog.ts` 的分类与懒加载激活策略；不要在系统提示词中写死未激活且未暴露的延迟工具名。
4. **桌面图标映射**：在 `desktop/src/renderer/lib/nerd-icon-map.ts` 的 `resolveToolIconKind` 为工具映射对应 Nerd 矢量图标类别。
5. **验证**：`node --test tests/policy.test.mjs tests/tool-contract.test.mjs`。

---

## 4. 新增或修改 Desktop RPC 方法

桌面端采用声明式单源 RPC 注册表，不要在 `main`、`preload`、`client` 三处手工复制方法名。

1. **共享类型**：在 `desktop/src/shared/protocol/<domain>.ts`（由 `desktop/src/shared/protocol.ts` 重导出）定义请求与响应接口。
2. **领域注册表**：在 `desktop/src/shared/rpc/domains/<domain>.ts` 登记方法名常量与 Schema 类型；若是新建领域，再挂入 `desktop/src/shared/rpc/registry.ts` 的 `DESKTOP_RPC_DOMAINS` 与 `DESKTOP_RPC_METHODS`。
3. **主进程实现**：在 `desktop/src/main/desktop-runtime/rpc-handlers.ts`（或拆分后的领域 handler）实现处理函数，确保工作区路径经 `workspace-auth.ts` 校验、不向未受信任路径写盘。
4. **前端调用**：通过 `getDesktopClient()` 调用（类型由注册表自动推导），禁止裸 `window.equaxis.*` 绕过协议校验。
5. **验证**：`npm --prefix desktop run typecheck` + `node --test desktop/tests/rpc-registry.test.mjs desktop/tests/protocol-ssot-desktop.test.mjs`。

---

## 5. 新增会话级前端缓存或 Slice 状态

桌面端使用有界 LRU 淘汰管理长会话内存，新增会话级 `Record<sessionId, ...>` 如果没接入清理，长跑必发生内存泄漏与删会话残留。

1. **状态定义**：在 `desktop/src/renderer/store/slices/<domain>-slice.ts` 定义状态与 Action，异步拉取必须带请求代际号或 `cwd`/`sessionId` 校验，防止快速切项目/切会话时慢响应覆盖新状态。
2. **LRU 淘汰与删除清理**：在 `desktop/src/renderer/store/slices/session-cache-helpers.ts` 的 `pruneSessionCaches` 与 `desktop/src/renderer/store/slices/session/session-crud-actions.ts` 的 `deleteSession` 中同步删除该 `sessionId` 键。
3. **审批与分屏隔离**：任何与运行态、审批、队列相关的事件必须按 `event.sessionId` 落位，不得因 `sessionId !== activeSessionId` 直接丢弃分屏次级会话事件。
4. **验证**：`node --test desktop/tests/session-retention.test.mjs desktop/tests/pr3-session-concurrency-watchdog.test.mjs`。

---

## 6. 新增设置页 Tab、设置项或桌面 UI 浮层

1. **后端先接通再露 UI**：没有运行期真实消费者的设置项禁止挂到界面（严禁空壳开关）。
2. **Tab 懒加载**：在 `desktop/src/renderer/components/SettingsModal.tsx` 中使用 `React.lazy` 挂载新 Tab，同步补齐设置搜索索引的 `titleKey`，保持 `SettingsModal` 外壳 chunk `< 120 KB`。
3. **原语与门禁**：
   - 使用 `SettingsPrimitives.tsx`（`SettingSection` / `SettingRow` / `ToggleSwitch` / `SegmentedControl` / `SelectControl`）与 `EquaxisSelect`，零原生 `<select>`。
   - 所有纯图标 `<button>` 必须带 `aria-label` 或 `aria-labelledby`。
   - 所有用户可见文本写入 `desktop/src/renderer/lib/locales/{zh,en}/` 双语字典，零硬编码单语。
   - 弹窗与下拉走 Portal，模态框接入 `useFocusTrap`，输入框回车/`Esc` 接入 `isImeComposingKeyEvent`，层级遵循 [DESIGN_SYSTEM.md](./DESIGN_SYSTEM.md) Z-Index 契约。
4. **验证**：`node scripts/check-a11y-icon-buttons.mjs` + `node scripts/check-i18n-ratchet.mjs --strict` + `node --test desktop/tests/equaxis-select.test.mjs desktop/tests/i18n-parity.test.mjs desktop/tests/bundle-size.test.mjs`。

---

## 7. 新增内部控制块标签（`<equaxis_*>`）

1. **命名规范**：统一使用 `<equaxis_<snake_case>>...</equaxis_<snake_case>>`，放入尾段上下文或独立消息槽位，不要塞进静态 `systemPrompt` 前缀。
2. **清洗与命名剥离**：同步核对 `desktop/src/shared/session-naming.ts`（确保控制块不会污染自动会话标题）、`desktop/src/shared/prompt-instruction.ts` 与 `src/harness/session-state.mjs`（确保不截断覆盖 `mission.objective`）。
3. **记忆与遥测隔离**：确认该标签内容不会被重复写入 `MEMORY.md` 或 `events.jsonl`。

---

## 8. 升级上游 Pi 内核或三端统一发版

### 升级 Pi 三件套（`@earendil-works/pi-{coding-agent,ai,tui}`）
1. 使用半自动脚本 `npm run bump:pi`（`scripts/bump-pi.mjs`），不要手工只改单个包。
2. 核对 `.pi/extensions/contracts.json` 的 `piRange`、根目录 `package.json`、`package-lock.json` 以及实际磁盘 `node_modules` 版本一致。
3. 更新 `README.md` / `README.zh-CN.md` 徽章与内联版本号，跑 `node scripts/check-pi-versions.mjs --strict-lockfile` 与 `node scripts/check-docs-drift.mjs`。

### 三端统一版本发布
1. 使用 `npm run release:bump`（`scripts/bump-version.mjs`）同步递增根目录 `package.json`、`desktop/package.json`、`crates/equaxis-native/Cargo.toml` 三端版本号。
2. 在 `CHANGELOG.md` 补齐与目标 Tag 一致的章节（发版流水线 `verifyChangelogForTag` 强制校验）。
3. 保持 `scripts/equaxis.mjs` 的 Git 文件权限位为 `100755`。
4. 完整跑过 `npm run verify:full`、`npm run desktop:test`、`npm run smoke:desktop` 及 [WINDOWS_REGRESSION_MATRIX.md](../WINDOWS_REGRESSION_MATRIX.md) 签收流程。

---

## 9. 改动 Agent 主链路生命周期时的 4 条旁路同步核对

凡改动启动、中止、权限模式、模型/凭据/代理/离线环境变量、超时看门狗或流式终态（`agent_end.willRetry` / `agent_settled` / `compaction_start`），**切忌只改主对话路径**，必须逐条核对以下 4 条旁路：

1. **Direct Pi RPC（`desktop/src/main/pi-rpc-adapter.ts` + `pi-rpc-transport.ts`）**：同步检查 `killProcessTree` 先于单杀父 PID、同分片 `settledCounter`、冷启动 `getState().model` 回写、热切 `setMode` 成功后再写本地状态。
2. **Hub Daemon 与 Warm Pool（`src/hub-daemon/pi-rpc-backend.mjs` + `managed-sessions.mjs` + `warm-pool.mjs` + `desktop/src/main/hub-daemon-client.ts`）**：同步检查 `canReuse` 环境变量指纹、Warm Pool 补热不继承 `zen`、重连 `cursorRewound`/`gap` 不覆写或倒灌、控制面事件（`compaction`/`auto_retry`/`notification.dispatch`）完整透传。
3. **无头定时任务（`desktop/src/main/desktop-runtime/runtime-factories.ts` + `schedule-runner.ts` + `src/hub-daemon/schedule-loop.mjs`）**：必须使用无头权限模式（`"dontAsk"` 而非 `"default"`）、等待终态而非中间 `agent_end`、`finally` 回收临时会话进程、支持 `persistentWorktree` 复用与锁 `staleTtlMs`。
4. **侧边对话（`desktop/src/main/extras/side-chat.ts`）**：必须尊重离线策略/代理/项目环境、不回退安装包 `.pi/settings.json`、经 `stdin` 传长 prompt（避开 Windows argv 长度上限）并支持取消。
