# Equaxis Roadmap

[简体中文](#zh-cn) · [Track progress in #232](https://github.com/6Riemann9/equaxis-agent/issues/232) · [Releases](https://github.com/6Riemann9/equaxis-agent/releases)

The first test of an upgrade is simple. Can you reopen yesterday’s project, use the same model and skill, and tell which messages were sent before the window closed?

**Stable release** · [M12, issue #132](https://github.com/6Riemann9/equaxis-agent/issues/132) tracks signing, notarization, distribution, and upgrade and rollback tests on Windows, macOS, and Linux. That work runs alongside the product milestones below. For published builds, check [GitHub Releases](https://github.com/6Riemann9/equaxis-agent/releases).

| Milestone | What users should be able to do | How we will check |
| --- | --- | --- |
| [M20 · Desktop reliability](https://github.com/6Riemann9/equaxis-agent/milestone/9) | Resume a project after an upgrade. Choose a model and insert a skill without losing a draft or its attachments. | Interrupt a queued request, restart, and check for duplicates. Verify a real model reply and inspect both themes at 100%, 125%, and 200% zoom. |
| [M21 · Reversible edits](https://github.com/6Riemann9/equaxis-agent/milestone/10) | Find affected callers, see overlapping worker assignments, and undo one file without losing unrelated work. | Give two workers overlapping paths. Restore one file and compare the result with the user’s original edits and the other worker’s changes. |
| [M22 · Background tasks](https://github.com/6Riemann9/equaxis-agent/milestone/11) | Approve a schedule, see the remaining budget, and stop a job or reject a proposed change. | Test completion, cancellation, denied approval, and budget exhaustion. Check actual runs, notifications, and writes after restart. |
| [M23 · Context and memory](https://github.com/6Riemann9/equaxis-agent/milestone/12) | Keep key decisions through compaction, inspect sources, and control which projects may share knowledge. | Change a source file and verify its memory is flagged. Revoke access and confirm later searches return no results from that project. |

Milestone numbers describe the planned sequence. [Issue #232](https://github.com/6Riemann9/equaxis-agent/issues/232) tracks priorities, dependencies, and acceptance evidence; follow-up workspace milestones are tracked in [M24–M29 Roadmap](docs/planning/ROADMAP_M24_M29.md) and [M30–M33 PA Expansion Plan](docs/planning/PA_EXPANSION_PLAN.md). To contribute, pick an open issue in the relevant milestone and follow the [contribution guide](CONTRIBUTING.md).

<a id="zh-cn"></a>

## Equaxis 路线图

[查看总进度 #232](https://github.com/6Riemann9/equaxis-agent/issues/232) · [发行记录](https://github.com/6Riemann9/equaxis-agent/releases) · [上一阶段 #131](https://github.com/6Riemann9/equaxis-agent/issues/131)

升级后，能否打开昨天的项目，用原来的模型和技能继续工作，并看清关窗前哪些消息已经发出？这是这一阶段首先要通过的测试。

**正式发行** · [M12 任务 #132](https://github.com/6Riemann9/equaxis-agent/issues/132) 与下列产品里程碑并行，跟踪签名、公证、分发，以及 Windows、macOS 和 Linux 上的升级与回滚演练。可下载的构建以 [GitHub Releases](https://github.com/6Riemann9/equaxis-agent/releases) 为准。

| 里程碑 | 用户能做什么 | 如何验收 |
| --- | --- | --- |
| [M20 · 桌面体验与升级](https://github.com/6Riemann9/equaxis-agent/milestone/9) | 升级后找回原项目，选择模型、插入技能时保留草稿与附件。 | 排队时中断并重启，核对消息没有重复发送。验证真实模型回复，在深浅主题下分别检查 100%、125%、200% 缩放。 |
| [M21 · 代码定位与撤销](https://github.com/6Riemann9/equaxis-agent/milestone/10) | 找到受影响的调用点，预先发现协作冲突，只撤销指定文件的改动。 | 给两个 Worker 分配重叠路径。恢复一个文件后，对照用户原有的修改和另一个 Worker 的成果。 |
| [M22 · 后台任务与审批](https://github.com/6Riemann9/equaxis-agent/milestone/11) | 批准定时计划、查看剩余预算，随时停止任务或拒绝变更提案。 | 分别测试正常完成、主动取消、拒绝审批和预算耗尽。重启后核对执行次数、通知和实际写入。 |
| [M23 · 上下文与记忆](https://github.com/6Riemann9/equaxis-agent/milestone/12) | 压缩后保留关键决策，查看记忆来源，按项目授权或撤销共享。 | 修改来源文件，检查旧经验是否标记为可能失效。撤销授权后，再次搜索不得返回该项目的内容。 |

里程碑编号表示计划顺序。优先级、依赖关系和验收证据统一记在 [#232](https://github.com/6Riemann9/equaxis-agent/issues/232)，后续演进规划见 [M24–M29 路线图](docs/planning/ROADMAP_M24_M29.md) 与 [M30–M33 PA 拓展计划](docs/planning/PA_EXPANSION_PLAN.md)。参与开发时，请从对应里程碑选择开放任务，并参考[贡献指南](CONTRIBUTING.md)和[验收计划](docs/verification/ACCEPTANCE_TEST_PLAN.md)。
