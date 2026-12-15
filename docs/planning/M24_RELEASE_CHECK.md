# M24 本地发布检查

2026-12-13，Windows 11 build 22631，PowerShell 7.5.4，Node 24.19.0，npm 11.17.0。检查全程离线，未启动桌面窗口。以下为并行开发期间的快照，后续修改需随候选包重新验证。

## 分支和整合顺序

共同基线为 `0ab0ab6`。本地 `main` 的 `01d5174` 涉及配置路径、CLI 和桌面体验，本地记录的 `origin/main` 独有 `4bffbe7`，改动两份 README 并增加 `ROADMAP.md`。两边各有一个独有提交，未联网刷新远端，也未执行合并。

03:23 的 `git status --porcelain` 共 477 条，349 条修改、1 条删除、127 条未跟踪，暂存区为空。目录统计按 Git 默认折叠规则计算，包含 desktop 313 条、src 53 条、tests 44 条、packages 22 条、.pi 17 条。后续整合建议如下。

1. 在独立的干净分支先核对配置迁移和两个 README 的路线图链接。单独核对未跟踪的 `snake/`、`test-results/`，不要批量收录整个工作区。
2. 先验证测试识别、用量和协议，再按功能合入用户路由、任务验收、双盲检查。各批一起核对实现、扩展合同和回归测试。
3. 在协议稳定后验收桌面工作台、任务中心及原生模块，最后更新生成文档和版本清单。每批都重跑受影响的测试。

## CLI 安装和恢复

用 `git archive` 从本地 HEAD 提取发包输入。分别对该副本和工作区执行 `npm pack --offline --ignore-scripts`。两份清单版本均为 1.5.0，以下模拟同版本换包，跨版本升级另需签收。

| 样本 | 文件数 | 包字节 | SHA-256 |
| --- | ---: | ---: | --- |
| HEAD | 917 | 3,559,976 | `09dc6cbe812b7805ebaf8fae65cf0c18511a34dce176e605a78460226df1b790` |
| 工作区 | 1,006 | 3,797,003 | `8ea846189fab3e809c95b3cbcf5d14da8de61d8c60b8fa5dcb29777679dd290c` |

工作区包包含任务验收、动态规则编辑器、验证卡、任务评测与任务中心源码。按文件名检查，未见本地授权文件、会话目录、依赖目录或上述未跟踪产物。该检查不覆盖正文中的敏感信息。

在含中文和空格的本地目录中隔离 HOME、应用数据、Agent 配置、缓存和临时目录。空缓存首次安装报 `ENOTCACHED`。复用锁文件并复制本机已装依赖及其 `.bin` 后，在独立 npm 项目使用 `npm install --offline --ignore-scripts --no-save <本地包>`，每步执行已装 CLI 的 `--version --json` 和 `model list --json`。无缓存、无预备依赖的冷安装仍需验证。

| 操作 | 实测结果 |
| --- | --- |
| 安装 HEAD | 安装成功，5 个模型角色 |
| 换工作区包 | 7 个角色，新增 critic 和 challenge，任务验收模块存在 |
| 尝试安装仅余前 384 字节的损坏包 | npm 返回 `Z_BUF_ERROR`，已安装 CLI 仍正常，7 个角色和模型配置模块哈希不变 |
| 重装 HEAD | 回到 5 个角色，新增验收模块不再存在，模型配置模块哈希与首次安装相同 |

四次检查的隔离用户设置文件 SHA-256 一致。损坏包场景覆盖解压失败后的可用性，未覆盖安装中断电、并发写入或数据库降级。

## Windows 门禁和待签收项

按 [Windows 回归矩阵](../WINDOWS_REGRESSION_MATRIX.md) 运行以下测试，43 项通过，无失败或跳过。窗口和打包布局部分使用测试脚本的隔离夹具。

```powershell
node --test tests/windows-regression-matrix.test.mjs tests/permission-matrix-windows.test.mjs tests/sandbox-windows-shell.test.mjs tests/stage-hygiene.test.mjs desktop/tests/windows-desktop-shell.test.mjs desktop/tests/stage-package-prebuilds.test.mjs
```

根仓 10 项检查逐项运行，首轮 8 项通过。生成文档已按生成器增量同步，异常分支补充了处理和说明。03:26 复跑 10 项全部通过。

直接运行 `assertCleanBundledPiSettings` 时，当前 `.pi/` 的未提交变更触发正式桌面打包门禁。未跳过门禁，未发布。正式候选还需在干净检出重跑全量根仓与桌面检查，签收 NSIS、便携包、Windows 10、无全局 Node、多屏 DPI、快捷方式与通知、真实卸载和跨版本回滚。
