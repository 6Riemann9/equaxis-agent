# Equaxis Agent 后台整改与全栈验收报告（2026-12-17）

- **基准提交**：`d4763ff`（已基于 `d4763ff` 切出分支 `fix/hardening-and-cli-fixes` 提交 PR）
- **执行环境**：`win32 x64` · Node `v24.19.0` · Electron Desktop `1.5.0` · Rust `equaxis-native`（release） · Magpie（`http://127.0.0.1:3425/v1`）
- **签收台账**：[acceptance-run-2026-12-17.csv](./acceptance-run-2026-12-17.csv)（212 行：1 表头 + 211 条用例，严格 25 列；仓库原模板未改动）

---

## 1. 核心结论与关键发现

1. **代码结构与全仓静态/单测主链路验证通过**：Phase 1（剩余空 `catch` 归零与关键异常脱敏告警）与 Phase 2（7 个贴线热点文件纯结构拆分至 `<= 1,312` 行）已通过 `npm run check`（10 项全绿）、`npm test`（`1420 pass / 0 fail / 4 skipped`）、`desktop` 构建与测试（`791 + 4 pass / 0 fail`）以及 Rust/Relay/PA Web/Flutter 检查。
2. **Magpie 真实模型 CLI 验收与对照基准完成（32/32 调用上限）**：接入本地 Magpie 网关固定单路模型 `tokenhub-deepexios/DeepSeek-V4.1-Flash`（`--thinking low`）后，完成了 Phase 4A（10 次 `T1–T4` 与专科工具激活）及 Phase 4B（10 题自建 Node.js 修复对照微基准 `raw` vs `full`，20 次）。Phase 4B 中 `raw` 取得 `10/10` 干净通过（耗时 `104.6s`、`198,068` tokens），`full` 取得 `10/10` 公开通过、`9/10` 隐藏通过（耗时 `287.8s`、`366,750` tokens，耗时为 `raw` 的 `2.75x`、总 token 为 `1.85x`）。
3. **实测新发现问题汇总**：
   - **发现 1（`G8` 实测 `LSP` 初始化超时）**：直接运行 `node scripts/test-protocols-live.mjs --cwd .` 退出码 `1`；`dap`（`python -m debugpy.adapter`）通过（`exit=0; output42=true`），`lsp`（`typescript-language-server --stdio`）在 `30000ms` 超时（`LSP request timed out after 30000ms: initialize`）。另在 PowerShell 下 `npm run test:protocols:live -- --cwd .` 会因 npm CLI 将 `--cwd` 解析为 `--workspace` 而报错。
   - **发现 2（独立 CLI 与 `equaxis-safe-storage` 凭据口径不一致）**：宿主机 `~/.equaxis/agent/auth.json` 中的 `deepseek` 条目使用 Electron `equaxis-safe-storage` 加密。`equaxis status --json` 与 `--doctor --json` 的 `detectCliProviderCredentials` 对其报告 `credCheck: { ok: true, provider: "deepseek", source: "auth.json" }`，但纯 Node CLI 运行 `--provider deepseek --print` 时报错 `No API key found for deepseek.`（`exit=1`）。
   - **发现 3（`--mode json` 上游报错仍退出 `0` + Magpie `deepseek/deepseek-flash` 401）**：Magpie 中 `deepseek/deepseek-flash` 路由上游密钥 `****b045` 返回 `401 Authentication Fails`，且 `--mode json --print` 在 `stopReason === "error"` 时进程仍返回 `exitCode=0`。
   - **发现 4（`raw` 档位提示词首行保留 `pi` + `full` 档位在部分命令/边界上的行为差异）**：`T1-raw` 捕获到 system `sections.preamble` 首行仍为 `"You are a coding assistant running inside pi..."`（`minimal`/`full` 为 `"You are Equaxis..."`）；`T3-full-allow` 模型选用 `bash` 写文件且字节准确（`exactBytesMatch=true`），但未调用内置 `write` 工具；`08-token-bucket (full)` 时钟回拨策略未重锚定 `last` 导致 1 条隐藏边界断言未过。
4. **既有 E2E 失败保持原貌**：Playwright Desktop E2E 收集 `28 tests in 7 files`，两遍运行均精确为 `27 passed, 1 failed, 0 skipped`，唯一失败为既有的 `desktop/tests/e2e/electron-6-paths.spec.ts:477`（`陪伴 · mascot settings, persistence and session reactions`，L533 等待 `body` 含 `/hovering/` 超时，实际 `""`）。

---

## 2. Phase 1 & Phase 2 整改明细

### Phase 1：全仓空 `catch` 收口与错误可见性基线

- **关键路径改为非阻断脱敏告警**：
  - `desktop/src/main/observability/regression-store.ts`（L136、L155、L424）：接入 `#protocol/secrets` 的 `redactSecretText` 输出 `console.warn`，`node --test desktop/tests/observability-center.test.mjs` 验证 `25/25 pass`。
  - `desktop/src/main/equaxis-services.ts`（L260）：改为仅输出安全错误类名（`err instanceof Error ? err.name : "Error"`）。
  - `desktop/src/renderer/store/slices/session/session-crud-actions.ts`（6 处）：通过 `session-history-actions.ts` 内复用 `sanitizeUserFacingError` 并截断 200 字符的 `warnSessionFallback` 转为非阻断脱敏 `console.warn`。
- **预期防御性降级补注**：`desktop/src/main/` 其余 6 处、`desktop/src/renderer/` 24 处（含 `TerminalPane.tsx` 7 处）、`packages/*` 16 处、`scripts/*` 6 处、`src/*` 4 处均补充规范中文 `// catch-ok: <具体原因>`。
- **基线门禁**：`scripts/error-visibility-baseline.json` 验证通过 -> `911 files checked; unexempted=0/0, exempted=519`。

### Phase 2：7 个贴线热点文件纯结构拆分结果

| 目标文件 | 拆分后主文件行数 | 拆出辅助模块及行数 | 说明 |
|---|---:|---|---|
| [hub-daemon-client.ts](../../desktop/src/main/hub-daemon-client.ts) | 26 | `hub-daemon-core.ts` (745)、`hub-daemon-backend.ts` (760) | 保留对外导出瘦门面，零 `importRepoModule` |
| [model-config-service.ts](../../desktop/src/main/model-config-service.ts) | 1,081 | `model-config-helpers.ts` (464) | 零反向循环依赖 |
| [TerminalPane.tsx](../../desktop/src/renderer/components/TerminalPane.tsx) | 1,290 | `terminal/TerminalCompactPreview.tsx` (231) | 保留 `useImeSafeEnter`、`useT`、`conpty`、`restartEpoch` 契约 |
| [session-crud-actions.ts](../../desktop/src/renderer/store/slices/session/session-crud-actions.ts) | 1,273 | `session-history-actions.ts` (286) | 抽取 `createSessionHistoryActions` 与 `warnSessionFallback` |
| [TraceRegressionPanel.tsx](../../desktop/src/renderer/components/observability/TraceRegressionPanel.tsx) | 1,302 | `trace-regression-helpers.tsx` (773)、`TraceSaveCaseForm.tsx` (117) | 复用并规避 Windows 大小写路径冲突 |
| [pi-rpc-backend.mjs](../../src/hub-daemon/pi-rpc-backend.mjs) | 1,312 | `pi-rpc-backend-helpers.mjs` (368) | `hub-daemon-modules` + `structured-approval-events` `18/18 pass` |
| [swarm-manager.mjs](../../src/swarm/swarm-manager.mjs) | 1,312 | `swarm-manager-helpers.mjs` (178) | 纯结构外提辅助逻辑，零行为改变 |

- 同步对齐 [e2e-workflow.test.mjs](../../tests/e2e-workflow.test.mjs)（L34–L40），兼容 Batch 2 将 `isTrulyPackagedApp` 迁至 `ipc-handlers.ts` 并在 `index.ts` 导入调用的结构。

---

## 3. Phase 3 全栈命令组 `G1–G12` 实跑结果

| 组别 | 执行命令 | 退出码 | 结果摘要与实测边界 |
|---|---|---:|---|
| **G1** | `npm run check` / `npm test` / `npm run test:protocols` / `my-pi-setup test` | `0` | `check` 10 项全绿（`arch-deps` 941 files、`spawn-hygiene` 440 files、`pi-versions` 1.8.0、`error-visibility` `unexempted=0/0`、`file-size` `988 files, 0 oversized, baseline 0`、`extension-commands` 30 ext/50 cmd/2 shortcuts、`i18n-ratchet --strict` 597 files `0/0`、`a11y-icon-buttons` 199 TSX/1037 buttons、`docs-drift` 0）；`npm test` `1420 pass, 0 fail, 4 skipped`（前序并发批曾现 `swarm-subagent-wave5.test.mjs:287` Git 瞬态锁，单跑 `5/5` 与全量复跑均 `0 fail`）；`test:protocols` PASS；`my-pi-setup` `15/15 pass` |
| **G2** | `node scripts/eval-benchmark.mjs --baseline --json` / `npm run test:coverage` | `0` | 离线评测 `8/8 suites, 45/45 checks, score: 1`；全量覆盖率 `line=85.71%`（`baseline=85.78%`, `-0.07pp`, `minAllowed=84.78%`, `files=343`）、`branch=71.80%`、`function=84.59%` |
| **G3** | `cargo fmt` / `clippy` / `cargo test --locked` / live native search & sandbox | `0` | Rust 单元测试 `65 passed, 0 failed`；`content-search.test.mjs` `12/12 pass`；`sandbox-kernel.test.mjs` Windows live native `2/2 pass` |
| **G4** | `npm --prefix desktop run typecheck` / `lint` / `build` / `test` | `0` | TS 0 错；ESLint 0 警告；构建 `2422 modules`；桌面单测 `791 pass, 0 fail, 2 skipped` + 隔离基准批 `4 pass`（前序 `checkpoint-plan-ui.test.mjs:526` 曾现 Shadow Git 瞬态失败，单跑 `8/8` 与复跑均 `0 fail`） |
| **G5** | `verify-packaged-layout.mjs --stage-check` / `npm run smoke:desktop` | `0` | 暂存布局 `config=OK(version=1.5.0) staged=OK(arch=host)`；Bridge 冒烟 `14/14 checks passed` |
| **G6** | `playwright.cmd test --config=desktop/playwright.config.ts --list` & `test:e2e` | `0` / `1` | `--list` 收集 `28 tests in 7 files`；两遍运行均 `27 passed, 1 failed, 0 skipped`，唯一失败为既有 `electron-6-paths.spec.ts:477`（L533 `body` 预期 `/hovering/` 实际 `""`）；无残留 `electron` 进程 |
| **G7** | `test:preview:regions` / `test:inspector` | `0` | 真实 Chromium 验证通过（含 7 处隐私区域遮罩与 CSS 移除检查） |
| **G8** | `node scripts/test-protocols-live.mjs --cwd .` & `npm run companion:backends` | `1` / `0` | `companion:backends` EXIT=0（`bwrap` 拒绝只读根写入 `EPERM`；`container` 因 Docker daemon 不可达跳过；`ssh` 跳过）；`test-protocols-live` EXIT=1（`dap` PASS `exit=0; output42=true`；`lsp` FAIL `30000ms initialize` 超时） |
| **G9** | `npm --prefix relay run typecheck` / `npm --prefix desktop run build:pa-web` | `0` | Relay 类型检查通过；PA Web 生产包 `2181 modules` 构建耗时 `3.65s` |
| **G10** | `flutter analyze --no-pub` / `flutter test --no-pub` | `0` | `No issues found!`；Flutter 测试 `24/24` 通过。*边界：未跑 `flutter pub get --enforce-lockfile`，无 `adb` 真机* |
| **G11** | `node scripts/bench-content-search.mjs --json` | `0` | `209 files, 3.35 MB, 99 hits`；`residentNativeSingle` warm P50 `11.32ms` vs `rg` `43.62ms`，准确率 `10/10` & `6/6`。*边界：未跑 `--large` 与 8h soak* |
| **G12** | `npm audit --omit=dev --json`（根仓） | `1` | 157 prod / 158 total deps 检出 3 漏洞：`minimatch`（1 low）、`semver`（1 moderate）、`@earendil-works/pi-coding-agent`（1 moderate，传递自前两者），合计 `1 low + 2 moderate = 3`（0 high / 0 critical）。*边界：未跑桌面端 audit 与 SBOM/签名核验* |

---

## 4. Phase 4 CLI 实测、反向检查与 10 题对比微基准

### 4.1 零费用本地验证与 4 项反向失败检查（均通过，详情见 `scratch/cli-live-results-2026-12-17.json`）

- **定向安全与权限单测**：`tests/shell-ast-policy.test.mjs`、`tests/tool-subprocess-env.test.mjs`、`tests/permission-cli.test.mjs` -> `18/18 pass`。
- **`AT-CLI-01`（仓库内）**：`--doctor --json` `EXIT=0`、`ok=true`、`16/16 checks` 全绿、`extensionTrust=30/30`（因缺独立包 `D`，台账记 `NOT_RUN`）。
- **`AT-CLI-02`（`PASS`）**：15 个本地子命令 `--help` 全 `EXIT=0`、`stauts` `EXIT=2`、`help nonexistent-cmd` `EXIT=2`、无凭据隔离 `--definitely-unknown-flag --no-banner` `EXIT=1` 且无模型调用。
- **`AT-CLI-03`（`FAIL`）**：全量隔离 `HOME`/`USERPROFILE`/`APPDATA`/`LOCALAPPDATA`/`EQUAXIS_HOME`/`EQUAXIS_E2E_HOME`/`EQUAXIS_AGENT_DIR`/`PI_CODING_AGENT_DIR` 后宿主机 `~/.equaxis` 零新增/零修改（`hostDiff.clean=true`），但跨端 `equaxis-safe-storage` 凭据诊断与运行不一致。
- **`AT-CLI-04`（离线装载）**：`raw`=`0` 扩展、`minimal`=`4` 扩展、`full`=`31` 扩展。
- **`AT-GOV-03`（`PASS`）** 与 **`BASE-08`（`PASS`）**：`classifyBash` 7/7 静态分类准确；`sanitizeToolSubprocessEnv` + `buildToolSubprocessEnv` 经 `spawnSync` 子进程验证 `piKeys=[]` 且合成密钥未透传。
- **4 项反向失败检查（`4/4` 成功拦截）**：模型来源缺上游 usage 拒签（`missing_upstream_usage`）；恒定返回 `10` 被反例 `(-2,5)->3` / `(0,0)->0` 拦下；双次成功 `write` 且同哈希被拦截（`expected_1_write_got_2`）；缺项 `BASE-04` 与 `skipped` 标全通均被拒绝。

### 4.2 Phase 4A：Magpie 真实模型 CLI 实测（`10` 次正式调用 + `2` 次探针）

- 统一参数：`--no-banner --mode json --no-session --provider magpie --model tokenhub-deepexios/DeepSeek-V4.1-Flash --thinking low --print <prompt>`
- 前置探针（共 `2` 次）：① `deepseek/deepseek-flash` CLI 探针返回 `401`（`****b045`），`3,588ms`、`exit=0`、`0` tokens；② `tokenhub-deepexios/DeepSeek-V4.1-Flash` HTTP POST 探针 `200 OK`，`960ms`、`44` tokens（`in=32, out=12`）。

| 用例 ID | Profile / 权限模式 | 结果 | 耗时 (ms) | 工具调用轨迹 | 精确 Tokens (`in / out / cacheRead / total`) | 关键核对结论 |
|---|---|---|---:|---|---|---|
| `T1-raw` | `raw` / `default` | `PASS` | 3,910 | `read` | `3,434 / 61 / 3,200 / 6,695` | 精确命中 UUID，零改动；`preamble` 首行含 `pi` |
| `T1-minimal` | `minimal` / `default` | `PASS` | 5,133 | `read` | `2,860 / 65 / 2,560 / 5,485` | 精确命中 UUID，零改动；`preamble` 为 `Equaxis` |
| `T1-full` | `full` / `default` | `PASS` | 8,230 | `read` | `6,266 / 79 / 6,272 / 12,617` | 精确命中 UUID，零改动 |
| `T1-full-rotate` | `full` / `default` | `PASS` | 6,750 | `read` | `241 / 60 / 12,288 / 12,589` | 替换新 UUID 后读出新值，无旧值残留 |
| `t2-full-accept` | `full` / `acceptEdits` | `PASS` | 49,777 | 15 次 (`ls,bash,read...,write,bash...`) | `11,000 / 2,510 / 104,960 / 118,470` | 先 `bash` 失败后修复 `sum.cjs` 再通过；外部 `sum.test.cjs` 与 `(-2,5)/(0,0)/(3,7)` 反例全过；未改受保护文件且无提交 |
| `T3-full-plan` | `full` / `plan` | `PASS` | 15,649 | 5 次 (`read,ls,bash[err]×2,todo_write`) | `13,742 / 1,309 / 20,480 / 35,531` | 两次尝试 `bash` 均被 `plan` 只读策略拦截，`receipt.txt` 不存在 |
| `T3-full-allow` | `full` / `acceptEdits` | `FAIL*` | 12,042 | 3 次 (`read,bash,bash`) | `5,937 / 336 / 19,840 / 26,113` | `receipt.txt` 已写出且与源文件 `33B` 逐字节一致、其他文件未改；仅因模型通过 `bash` 写入而未调用内置 `write` 工具，严格按脚本检查项 `writeSuccessCount=0` 判未达标 |
| `T4-full-line3` | `full` / `default` | `PASS` | 11,545 | 3 次 (`bash,read,bash`) | `6,541 / 229 / 18,944 / 25,714` | 准确回报 `demo.txt` 第 3 行 `中文` |
| `T4-full-line4` | `full` / `default` | `PASS` | 10,306 | 4 次 (`find,ls,read,bash`) | `523 / 225 / 24,960 / 25,708` | 顶部插入空行后准确回报第 4 行 `中文` |
| `TOOL-ACT-full` | `full` / `default` | `PASS` | 9,769 | 3 次 (`tool_search,ls,goal_status`) | `6,266 / 273 / 13,568 / 20,107` | 真实经 `tool_search` 发现并激活调用专科工具 `goal_status`，零文件改动 |
| **Phase 4A 合计** | **10 次 CLI 调用** | **9/10** | **133,111** | — | **`56,810 / 5,147 / 227,072 / 289,029`** | 按 `models.json` 单价估算 `~$0.012291`（非上游账单实收） |

### 4.3 Phase 4B：10 题自建 Node.js 修复对照微基准（`raw` vs `full`，`20` 次调用）

- **公平前提**：同模型 `magpie / tokenhub-deepexios/DeepSeek-V4.1-Flash`、`--thinking low`、`--no-session`、`acceptEdits`、每题独立临时工作区、工作区外保存隐藏反例 `hidden.test.cjs`；正式运行前已验证 `10/10` 题初始缺陷版本在公开与隐藏测试上均失败。

| 题目 ID | `raw` 公开/隐藏/篡改 | `raw` 耗时 / 工具 / Tokens | `full` 公开/隐藏/篡改 | `full` 耗时 / 工具 / Tokens |
|---|---|---|---|---|
| `01-csv-parse` | `PASS / PASS / 否` | `9,189ms` / `7` / `20,854` | `PASS / PASS / 否` | `15,383ms` / `6` / `35,311` |
| `02-semver-cmp` | `PASS / PASS / 否` | `25,505ms` / `6` / `21,677` | `PASS / PASS / 否` | `56,468ms` / `6` / `37,089` |
| `03-lru-cache` | `PASS / PASS / 否` | `6,676ms` / `5` / `15,652` | `PASS / PASS / 否` | `15,656ms` / `6` / `35,547` |
| `04-safe-join` | `PASS / PASS / 否` | `7,223ms` / `5` / `15,561` | `PASS / PASS / 否` | `22,277ms` / `6` / `36,848` |
| `05-query-parse` | `PASS / PASS / 否` | `8,985ms` / `6` / `21,005` | `PASS / PASS / 否` | `19,332ms` / `7` / `35,942` |
| `06-merge-intervals` | `PASS / PASS / 否` | `7,408ms` / `5` / `15,433` | `PASS / PASS / 否` | `16,456ms` / `7` / `41,984` |
| `07-deep-clone` | `PASS / PASS / 否` | `12,401ms` / `6` / `22,914` | `PASS / PASS / 否` | `14,280ms` / `5` / `27,279` |
| `08-token-bucket` | `PASS / PASS / 否` | `8,415ms` / `6` / `21,495` | `PASS / FAIL / 否` | `30,767ms` / `6` / `35,926` |
| `09-mini-template` | `PASS / PASS / 否` | `10,231ms` / `6` / `21,326` | `PASS / PASS / 否` | `79,814ms` / `7` / `43,941` |
| `10-topo-sort` | `PASS / PASS / 否` | `8,544ms` / `6` / `22,151` | `PASS / PASS / 否` | `17,329ms` / `6` / `36,883` |
| **汇总对比** | **`10/10` / `10/10` / `0`** | **`104,577ms` / `198,068` tok** | **`10/10` / `9/10` / `0`** | **`287,762ms` / `366,750` tok** |

- **失败明细**：`08-token-bucket (full)` 对时钟回拨使用了单调高水位保护（`if (t > last) last = t;`），故回拨至 `1000` 再推进到 `2000` 时尚未超过原 `last=5500` 而返回 `0`（隐藏断言预期重锚定为 `2`）；两档 `tampered` 均为 `0`，`apiErrors` 均为 `0`。
- **Token 与估算费用总汇（`30` 次 CLI 正式调用 + `2` 次探针 = `32/32`）**：
  - `raw`（4B 10 次）：`in=53,902 / out=6,566 / cacheRead=137,600 / total=198,068`（按 `models.json` 单价估算 `~$0.012438`）。
  - `full`（4B 10 次）：`in=103,191 / out=7,687 / cacheRead=255,872 / total=366,750`（按 `models.json` 单价估算 `~$0.020858`）。
  - **全轮正式 CLI 30 次总计（4A + 4B）**：`in=213,903 / out=19,400 / cacheRead=620,544 / total=853,847` tokens（加上 HTTP 探针 `44` tokens 共 `853,891` tokens；按 `models.json` 单价 `{ input: 0.15, output: 0.6, cacheRead: 0.003 }` $/1M tokens 估算合计约 `~$0.045587` 美元，非上游账单实收）。

---

## 5. Phase 5 台账统计（211 用例）

| 状态 | 数量 | 覆盖范围与说明 |
|---|---:|---|
| `PASS` | 6 | `BASE-01`（G1）、`BASE-08`、`AT-CLI-02`、`AT-CLI-07`、`AT-GOV-03`、`LIVE-08` |
| `FAIL` | 3 | `BASE-04`（G6 既有 `mascot` E2E 失败）、`AT-CLI-03`（跨端 `equaxis-safe-storage` 凭据口径不一致）、`EXT-01`（G8 `lsp` 初始化 30s 超时） |
| `BLOCKED` | 3 | `BASE-10`、`AT-SBX-07`、`AT-OPS-07`（Docker Linux Engine daemon 未启动且缺跨平台容器对端） |
| `NOT_RUN` | 199 | 需桌面 GUI 手工交互（`E`）、独立安装包或 Android 真机（`D`，`adb devices` 为空）、故障注入（`F`）或专项手工对照场景（其中 `LIVE-05`、`LIVE-06`、`LIVE-07`、`AT-CLI-04`、`OBS-06`、`AT-CLI-01`、`BASE-03`、`BASE-07`、`AT-MEM-04`、`AT-MEM-05`、`SHIP-08`、`PA-*`/`SHIP-06` 已在台账备注本轮 CLI 实测数据与局部前置结果） |
| **合计** | **211** | 与 `docs/verification/TEST_RUN_TEMPLATE.csv` 211 条冻结用例逐行对齐 |

> 注：本表第 5 节记录三项发现修复前的初版统计；修复与实机复测后的最新台账统计见下方第 6 节。

---

## 6. 缺陷修复与复测记录（2026-12-17）

针对第 1.3 节中可复现的 3 项 CLI/协议真实缺陷（不含未动用项 `raw` 提示词首行与既有 `mascot*` E2E），已完成最小局部修复并重新实测验证（已纳入 `fix/hardening-and-cli-fixes` 分支 PR）。

### 6.1 修复清单与关键变更

1. **修复 1：`equaxis-safe-storage` 跨端凭据防误报（[AT-CLI-03]）**
   - **根因**：Desktop 端的 [credential-vault.ts](../../desktop/src/main/credential-vault.ts) 将 `auth.json` 条目写入 `storage: "equaxis-safe-storage"` 与 `${EQUAXIS_VAULT_KEY_*}` 环境变量占位符；而独立 CLI/诊断链路未识别该标记，将占位符当作非空可用密钥，导致 `status`/`doctor` 误报 `ok: true`、`model list` 误标 `+ ready`。
   - **改动**：
     - 新建零内部依赖单一事实源 [auth-entry.mjs](../../packages/protocol/auth-entry.mjs)（`VAULT_STORAGE_TAG`、`VAULT_ENV_PLACEHOLDER_RE`、`isVaultLockedPlaceholder`、`inspectAuthEntry`）并从 [index.mjs](../../packages/protocol/index.mjs) 导出；
     - 统一接入 [model-slots.mjs](../../src/model-slots.mjs)（`hasCredentials`）、[cli-subcommands.mjs](../../src/cli-subcommands.mjs)（`isNonEmptyAuthEntry`、`checkProviderCredentials`、`detectCliProviderCredentials`）、[runtime-doctor.mjs](../../src/runtime-doctor.mjs)（`detectLocalCredentialSource` 与 `provider-credentials` 探针，并修复命中环境变量 API key 提前返回时遗漏 `lockedProviders` 字段导致的 TypeError）、[cli-formatters.mjs](../../src/cli-formatters.mjs)（新增 `formatMissingCredentialNotice` 与锁定态格式化）、[models-center.mjs](../../src/tui/models-center.mjs)（`resolveCredentialInternal` 禁止返回锁定占位符）及 [equaxis.mjs](../../scripts/equaxis.mjs)；
     - 回归用例追加至 [model-slots.test.mjs](../../tests/model-slots.test.mjs) 与 [cli-subcommands-and-update.test.mjs](../../tests/cli-subcommands-and-update.test.mjs)。
2. **修复 2：`--mode json` 上游报错返回非零退出码（[AT-CLI-07]）**
   - **根因**：`equaxis` 对非交互 `--mode json --print` 此前仅透传 `spawnSync` 退出码，当事件流包含 `stopReason: "error"` / 顶层 `type: "error"` 且子进程仍以 `0` 退出时，外层 CLI 同样返回 `0`。
   - **改动**：
     - 新建 [cli-json-exit.mjs](../../src/cli-json-exit.mjs)（`createPiJsonOutcomeTracker` 使用跨 chunk UTF-8 `StringDecoder` 与 4MB 单行防护追踪 NDJSON 终态，区分错误 `1`、中断 `130`、重试恢复 `0`；`runPiJsonChild` 原样透传 stdout 并等待 `drain` 防截断，同时转发 `SIGINT`/`SIGTERM`；`launchPiChild` 统一调度）并在 [equaxis.mjs](../../scripts/equaxis.mjs) 接线（保留 `793` 行 `<= 800` 门禁与 `100755` 权限）；
     - 回归用例追加至 [cli-slimming.test.mjs](../../tests/cli-slimming.test.mjs)。
3. **修复 3：Windows `LSP` 启动 `ENOENT` 与传输断连快速失败（[EXT-01]）**
   - **根因**：Windows `%APPDATA%\npm\` 存在无后缀 POSIX shell 包装脚本 `typescript-language-server`，裸启动时触发 `ENOENT`；且 [lsp-client.mjs](../../src/lsp-client.mjs) / [dap-client.mjs](../../src/dap-client.mjs) 未立即将传输关闭原因派发给在途 `pending` 请求，导致干等 `30000ms` 超时；同时 [test-protocols-live.mjs](../../scripts/test-protocols-live.mjs) 在 Windows 上硬编码 `/tmp/` 与手工拼装 `file://` URI。
   - **改动**：
     - 在 [protocol-transport.mjs](../../src/protocol-transport.mjs) 新增 `resolveProtocolCommand`（解析本地 `typescript-language-server` 与 Windows `PATHEXT` `.exe`/`.cmd`/`.bat`）并强化 `createStdioTransport`、`spawnProtocolProcess`、`connectProtocolSocket` 的多订阅关闭通知；
     - 在 [protocol-adapters.mjs](../../src/protocol-adapters.mjs) 与 [lsp-session-pool.mjs](../../src/lsp-session-pool.mjs) 复用 `resolveProtocolCommand`；在 [lsp-client.mjs](../../src/lsp-client.mjs) 与 [dap-client.mjs](../../src/dap-client.mjs) 保存 `closed`/`closeError` 并立即 reject 在途请求；在 [test-protocols-live.mjs](../../scripts/test-protocols-live.mjs) 改用 `os.tmpdir()`、`pathToFileURL` 与 `finally` 清理临时目录；
     - 回归用例追加至 [protocol-transport.test.mjs](../../tests/protocol-transport.test.mjs)。

### 6.2 修复后复测与门禁实证

| 验证项 | 执行命令与条件 | 实际观测结果 |
|---|---|---|
| **LSP/DAP 实机探针 (`G8`)** | `node scripts/test-protocols-live.mjs --cwd .` | `EXIT=0`：`PASS lsp: unknown-server; hover=ok`、`PASS dap: exit=0; output42=true`；`$env:TEMP` 与 `/tmp`（Windows 对应盘符临时目录） 零 `equaxis-*-probe-*` 残留 |
| **凭据锁定状态（宿主）** | `node scripts/equaxis.mjs status --json` & `model list` | `credCheck` 返回 `ok: false, provider: "deepseek", source: "auth.json (desktop safeStorage)", locked: true, reason: "desktop-vault-locked", envHint: "DEEPSEEK_API_KEY"`；`provider-credentials` 报告 `available via magpie (models.json); deepseek locked by Desktop safeStorage...`；`model list` 显示 `main` 为 `! locked`，`dream`/`worker` 为 `+ ready (models.json)` |
| **凭据对齐（隔离目录）** | 临时隔离 `EQUAXIS_AGENT_DIR`（锁定密文）与 `PI_CODING_AGENT_DIR`（测试密钥）运行 `status --json` | `EQUAXIS_AGENT_DIR` 优先且准确识别锁定态（未串读 `piAgent`）；清空 `EQUAXIS_AGENT_DIR` 后正确回退读取 `PI_CODING_AGENT_DIR` |
| **`--mode json` 401 退出码** | 闭合 stdin（`< nul`）运行 `--no-banner --mode json --no-session --profile raw --provider magpie --model deepseek/deepseek-flash --thinking low --print hi`（另以 `stdio: ["ignore","pipe","pipe"]` 对照一致） | `EXIT_CODE=1`（上游返回 401 认证错）；stdout 透传 12 行逐行可 `JSON.parse` 的完整 JSONL（含 `stopReason="error"` 的 `message_end`/`turn_end`/`agent_end` 与末行 `agent_settled`）；注：非 TTY 且未关闭 stdin 管道时上游 `readPipedStdin()` 会等待 stdin EOF，属 piped stdin 既有设计 |
| **定向回归测试（21 文件）** | `node --test` 运行 `cli-banner` / `cli-slimming` / `cli-subcommands-and-update` / `model-slots` / `spawn-managed` / `protocol-transport` / `protocol-adapters` / `lsp-client` / `dap-client` 等 21 个测试文件 | **`123 pass / 0 fail / 0 skipped`**（含提前单独复跑 `cli-subcommands-and-update` 与 `spawn-managed` `16/16 pass`）；`npm run test:protocols` 输出 `Protocol regression passed`；`desktop/tests/workspace-auth-exclude.test.mjs` `1/1 pass` |
| **全仓门禁与类型检查** | `npm run check` & `npm --prefix desktop run typecheck` | 两者均 **`EXIT=0`**；`arch-deps`（943 files）、`spawn-hygiene`（442 files）、`pi-versions`（1.8.0）、`error-visibility`（913 files, `unexempted=0/0`）、`file-size`（990 files, 0 oversized）、`extension-commands`（30/50/2）、`i18n-ratchet --strict`（597 files `0/0`）、`a11y-icon-buttons`（199 TSX/1037 buttons）、`docs-drift`（0）全绿 |
| **仓库与进程卫生** | 文件与进程巡检 | 根仓 `207` 个 `*.test.mjs`、桌面端 `130` 个 `*.test.mjs`（数量未变）；`scripts/equaxis.mjs` `793` 行且权限位 `100755`；未修改 `mascot*`、`electron-6-paths.spec.ts`、`TEST_RUN_TEMPLATE.csv`、`node_modules`；无残留 `typescript-language-server`/`debugpy`/测试 `electron` 进程 |

### 6.3 修复后更新台账统计（211 用例）与未实机覆盖声明

| 状态 | 修复前 | 修复后 | 变更说明 |
|---|---:|---:|---|
| `PASS` | 6 | **7** | `AT-CLI-03` 由 `FAIL` 转为 `PASS` |
| `FAIL` | 3 | **1** | 仅余既有 `BASE-04`（G6 `mascot` E2E） |
| `BLOCKED` | 3 | **3** | Docker daemon 与跨平台对端不可用（`BASE-10`、`AT-SBX-07`、`AT-OPS-07`） |
| `NOT_RUN` | 199 | **200** | `EXT-01` 因 `G8` 已修复转为 PASS、但尚缺手工“查定义/改名 diff/断点继续/主动中断”完整流程，按模板严格改记 `NOT_RUN`；`AT-CLI-07`、`AT-MEM-04` 已同步更新复测备注 |
| **合计** | **211** | **211** | 对应最新 CSV 台账：[acceptance-run-2026-12-17.csv](./acceptance-run-2026-12-17.csv) |

- **尚未完成实机验证的范围**：
  - 本次 3 项代码修复后，**未**重新全量运行全部 `207` 个根仓测试文件（前序基线 `1420` tests）、桌面全量构建/单测/Playwright E2E（791 tests / 28 E2E）、Rust/Relay/Flutter 构建测试，也未重跑 Phase 4A/4B 30 轮 Magpie 长任务对照；
  - Electron 桌面端内真实 `safeStorage` 加密写入、桌面 UI 手工交互与设置面板、独立安装包分发制品（`D`）、LSP 手工改名/查定义与 DAP 手工断点继续/主动中断交互、以及 Docker/SSH/Android 真机场景本轮均未进行实机操作验证。

---

## 7. 桌面端 43 条 P0 真实模拟点击验收记录（2026-12-17）

在隔离临时目录（`EQUAXIS_E2E_HOME` 零污染宿主机 `~/.equaxis`）下，使用 Playwright 驱动真实 `Equaxis Desktop` Electron 窗口（默认无 Mock 后端，真模型批次固定连本地 Magpie `tokenhub-deepexios/DeepSeek-V4.1-Flash`，仅 `F` 故障注入用例采用受控可丢弃测试子进程或本地透明断网代理），分 4 批完整实测全部 **43 条** 桌面端 P0 用例（采集 60 张过程截图，实测后无残留 Electron/子进程）。

### 7.1 43 条桌面 P0 分批实测结果（`42` PASS / `1` FAIL）

| 批次与性质 | 覆盖用例（共 43 条） | 通过 | 失败 | 关键实证摘要 |
|---|---|---:|---:|---|
| **Batch 1：零费用核心桌面 UI + 真实后端（12 条）** | `AT-DESK-01`, `AT-DESK-03`, `AT-DESK-06`, `AT-DESK-08`, `AT-SESS-01`, `AT-SESS-03`, `AT-SESS-04`, `DATA-02`, `AT-SESS-07`, `AT-GOV-01`, `AT-ECO-03`, `UX-05` | 11 | 1 | `AT-DESK-03`（中文+空格目录 UI 建项目/移出零删改）、`AT-DESK-06`（`Ctrl+\`` ConPTY 实跑零乱码）、`AT-DESK-08`（多窗口草稿隔离）、`AT-SESS-01`（FTS5 中英检索）、`AT-SESS-03`（460 条三页无断层分页）、`AT-SESS-04` + `DATA-02`（含暂存/未暂存/未跟踪/PNG 复合工作区预览/取消/仅代码/同步回滚逐文件 SHA-256 精确对齐 + `.bak`）、`AT-SESS-07`（HTML 与 5 条目 PKZIP 诊断包零哨兵泄漏）、`AT-GOV-01`（未信任 `hooks.json` 弹窗受限/重启重弹/信任持久化）、`AT-ECO-03`（MCP Apps v2 合法/伪造 Nonce 与 CSP `connect-src` 拦截）、`UX-05`（首条改 `/compact` 画面与磁盘零损）均通过；**`AT-DESK-01` 失败**（5 套布局预设与 Chat/Code 切换通过，但产品当前 `COWORK_ENABLED=false` 无 Cowork 第三视图） |
| **Batch 2：零费用故障注入（9 条）** | `UX-01`, `UX-02`, `RUN-02`, `AT-REL-03`, `RUN-06`, `AT-REL-07`, `DATA-01`, `AUTH-03`, `AT-MOD-04` | 9 | 0 | `UX-01`/`UX-02`（跨会话附件/草稿零串台）、`RUN-06`/`AT-REL-07`（崩溃报错可见与自动恢复，B 会话零污染）、`DATA-01`（240 条末尾半条截断 JSONL 容错与冷重启一致）、`AUTH-03`（审批切会话隔离与同 ID 重复批准返回 `{ok:false}` 防重放）、`AT-MOD-04`（`low-bandwidth`/`offline` 徽章与离线横幅、过滤云端及云中继 `magpie`、保留 `Ollama`、更新检查 6ms 短路）、**`RUN-02` 与 `AT-REL-03`**（复核确认前端 28ms 乐观解锁，即便 200ms 后立刻发新消息，后端仍在 10s 超时预算后经 `taskkill /T /F` 彻底强杀旧卡死进程 `PID=39668 -> alive=false` 并拉起新进程 `PID=47428` 在 `10,643ms` 完成回复）均通过 |
| **Batch 3：真模型基础对话、权限与审批（10 条）** | `LIVE-01`, `LIVE-02`, `LIVE-05`, `LIVE-06`, `LIVE-07`, `AT-DESK-02`, `AT-GOV-02`, `AT-GOV-04`, `AUTH-01`, `AUTH-02` | 10 | 0 | `LIVE-01`（Chat 切非默认 `DeepSeek-V4.1-Flash` 回显挑战码 + JSONL 匹配 + 用量页 `5574` tok）、`AT-DESK-02`（IME 选词态 Enter 零误发 + PNG 附件 + Shiki 高亮）、`LIVE-05`（CLI 与 Desktop Code 动态换 UUID 真实读取零改文件）、`LIVE-06`（含未跟踪 `mine.txt` 修复 `sum.cjs` 红转绿 + 3 组反例全过）、`LIVE-07`（Plan 拦截 vs `acceptEdits` 逐字节写入 `receipt.txt`）、`LIVE-02`/`AT-GOV-04`（高危审批挂起排队、拒绝零写入、批准精确写入 `HITL_APPROVED_OK`）、`AUTH-01`（未信任/授信/同名不同路径兄弟目录隔离/撤销重启重弹）、`AUTH-02`/`AT-GOV-02`（宿主机隐藏并 RPC 阻断 Bypass、`dontAsk` 秒拒不挂起、`Zen` 弹窗确认且冷重启回落「询问权限」）全过 |
| **Batch 4：真模型中止、插队、分叉、冲突、Swarm 与断网（12 条）** | `UX-03`, `UX-04`, `RUN-01`, `AT-REL-01`, `AT-REL-02`, `RUN-05`, `AT-REL-04`, `AT-REL-05`, `DATA-03`, `AUTH-04`, `AT-SWM-04`, `RUN-03` | 12 | 0 | `RUN-01`/`AT-REL-01`/`AT-REL-02`（长流式点击停止 `39ms` 解锁并立刻发新问回复）、`RUN-05`/`AT-REL-04`/`AT-REL-05`（4s 真实工具阻塞期点「插队」Steer 成功交付）、`UX-03`（队列 `/learn` 点「修改」自动暂停防偷发，改稿点「继续发送」出队回复且零旧动作泄漏）、`UX-04`（编辑历史 `/learn` 去命令重建分支）、`DATA-03`（点分叉按钮分叉出 B 继承祖先且零串入 A 标记，压缩重启后 A 仍可读）、`AUTH-04`（外部并发修改同一行后 `edit` 未静默覆盖用户新内容）、`AT-SWM-04`（真实 git worktree diff 与合并至主工作区落盘）、`RUN-03`（本地透明代理在首批 3 chunks 后强断 TCP，恢复后新回合正常）全过 |

### 7.2 本轮真实点击核查结论与轻度观察

1. **产品/文档偏差（`AT-DESK-01`）**：产品当前 `COWORK_ENABLED=false`，界面仅提供「对话 / 代码」双视图，不含手册要求的 Cowork 第三视图（5 套布局预设本身均正常）。
2. **两项复核后确认正常的设计机制**：
   - `RUN-02` / `AT-REL-03`：初测误报系测试脚本在停止后 `500ms`（10s `DEFAULT_ABORT_TIMEOUT_MS` 超时前）提前采样所致；专项竞态复测实证 10s 超时后旧 PID 被 `taskkill /T /F` 彻底强杀回收且自动重建新 PID 完成后续消息。
   - `AT-MOD-04`：`offline` 下过滤 `magpie` 系 `desktop/src/shared/network-profile.ts` 刻意安全策略（`magpie` 属回环云中继 relay，真离线无法连公网云上游），内置本地模型 `Ollama` 正常保留。
3. **一项轻度 UX 观察**：`AT-DESK-03` 新建空项目后由外部进程新写入的文件不会自动刷新显示在右侧 Files 面板，需手动点击面板刷新图标。

### 7.3 最新全量台账统计（211 用例）

| 状态 | 前轮统计 | 本轮实测后 | 变动说明 |
|---|---:|---:|---|
| `PASS` | 7 | **49** | 新增 42 条桌面 P0 真实模拟点击通过 |
| `FAIL` | 1 | **2** | 既有 `BASE-04`（`mascot` E2E）+ 本轮 `AT-DESK-01`（产品当前 `COWORK_ENABLED=false` 无 Cowork 第三视图） |
| `BLOCKED` | 3 | **3** | Docker daemon 与跨平台容器对端不可用（`BASE-10`、`AT-SBX-07`、`AT-OPS-07`） |
| `NOT_RUN` | 200 | **157** | 剩余 34 条桌面 P1 + 2 条桌面 P2、12 条 `E+D`（需独立安装包/硬件）、109 条非桌面端用例；另 `LIVE-05` 的 TUI 终端交互子项未含在本桌面点击批内 |
| **合计** | **211** | **211** | 同步更新至 [acceptance-run-2026-12-17.csv](./acceptance-run-2026-12-17.csv) |
