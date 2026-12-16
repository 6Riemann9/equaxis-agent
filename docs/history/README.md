# Equaxis 历史文档与架构演进归档索引

本目录用于记录 Equaxis 在向 **纯 Node.js 微内核 + Rust 原生可选底座** 演进过程中已归档或合并清理的历史设计稿、审计报告与迁移快照，供维护者溯源架构决策。

> 现行权威文档请回到根目录 [README.md](../../README.md) / [README.zh-CN.md](../../README.zh-CN.md)，以及 [ARCHITECTURE.md](../ARCHITECTURE.md) 与官方手册集合。本目录已通过 [.npmignore](../../.npmignore) 从 npm 发布包中排除，不参与运行期文档漂移校验中的活跃产品断言约束。

---

## 已归档历史文档清单

以下历史文件曾在架构重组与文档精简阶段移除，当前可通过 Git 历史精确检视对应快照：

| 历史文件名 | 原定位与内容摘要 | 清理 / 归档 Commit | 查看快照命令 |
| --- | --- | --- | --- |
| `PAPER_DRIVEN_IMPROVEMENTS.md` | 早期基于多篇智能体论文推导的记忆、Prefix 稳定与上下文工程实验路线图（相关实现已落盘至 `packages/memory`、`prefix-stability` 与 `context-hygiene`） | `a1a67ae` (`2026-12-07`) | `git show a1a67ae~1:docs/PAPER_DRIVEN_IMPROVEMENTS.md`（或根目录旧路径） |
| `ARCHITECTURE_REDUCTION_DIRECTIVE.md` | 运行面精简与移除重型 Python / 旧 Web 桥接层的架构减法指令 | `a1a67ae` (`2026-12-07`) | `git show a1a67ae~1:ARCHITECTURE_REDUCTION_DIRECTIVE.md` |
| `ARCHITECTURE_REDUCTION_REPORT.md` | 架构减法实施后的代码行数、模块合并与冗余剥离核验报告 | `a1a67ae` (`2026-12-07`) | `git show a1a67ae~1:ARCHITECTURE_REDUCTION_REPORT.md` |
| `EQUAXIS_OPTIMIZATION_PLAN.md` | 多阶段性能优化与延迟/缓存优化计划（已转化为各微内核基准与 `eval-benchmark.mjs`） | `a1a67ae` (`2026-12-07`) | `git show a1a67ae~1:EQUAXIS_OPTIMIZATION_PLAN.md` |
| `PENDING_BUGS_20261216.md` | 第五轮只读 Codex 复核清单（基线 `a629242` 下的 F01–F10；已通过 PR `#236`–`#239` 于 `2026-12-16` 全部修复合入 `main`） | 归档保留（原位于 `docs/engineering/`） | 查看当前归档正文 [PENDING_BUGS_20261216.md](PENDING_BUGS_20261216.md) |

同步在 `a1a67ae` 中被整合入新体系的历史文档还包括 `FILE_ARCHITECTURE.md`、`SECURITY_AUDIT_REPORT.md`、`UNIFIED_RUNTIME.md` 与 `CHAPTER_7_MODEL_POST_TRAINING_STUDY_GUIDE.md`（学习笔记，非工程文档）。

---

## 关键架构收敛里程碑（Git 提交溯源）

| Commit | 日期 | 提交主题 | 核心变更摘要 |
| --- | --- | --- | --- |
| `8c9d02d` | `2026-12-03` | `chore(cleanup): 移除旧版 pi-web、harbor_eval、Python 桥接与冗余 vendored 扩展` | 彻底移除 `bridge/*.py`、`harbor_eval`、旧 `pi-web.ts` 及重复的 vendored 扩展目录，确立纯 Node.js 栈与零 Python 依赖边界 |
| `761ddbf` | `2026-12-03` | `feat(runtime): 落地微内核运行面、五层沙箱加固、默认 standard profile 与离线基准评测` | 拆出 `#protocol` / `#sandbox` / `#memory` / `#observability` 四个微内核包、五层沙箱、默认 `standard` Profile 与 `scripts/eval-benchmark.mjs`，同时清理遗留 Python 记忆脚本 |
| `a1a67ae` | `2026-12-07` | `docs(readme): purge legacy docs and ship v1.5 flagship README & docs (#170)` | 删除 8 份陈旧草稿与学习笔记文档，发布面向 Equaxis `v1.5.0` 的新版中英文 README 与首批核心架构手册 |

如需比对某份历史设计在重构前的原文，推荐在本地仓库使用只读命令：

```bash
git log --stat --diff-filter=D -- summary-or-filename
git show 8c9d02d --stat
git show 761ddbf --stat
git show a1a67ae --stat
```
