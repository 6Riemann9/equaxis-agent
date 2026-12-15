---
status: accepted
---
# 0007. 收敛为三档 Profile 与懒加载工具目录，并划清三套多代理边界

我们决定将 `Runtime Profile` 从 4 档收敛为 `raw` / `minimal` / `full`（移除历史 `standard`），默认启用 `full` 并将低频专科工具保持 `defaultActive: false`、经 `tool_search` 按需激活；同时通过 `COWORK_ENABLED` 停用桌面旧 Cowork 视图，将多代理体系永久划分为三块互不重叠的职责：**Swarm**（单任务带消息板与隔离 Worktree 的并发协作）、**Subagent Engine**（单会话一次性受控子任务，遵循 No-Replay）与 **Companion**（跨会话持久化队友与 Routine）。

此前 4 档 Profile 造成用户困惑且文档反复漂移，默认暴露全量工具又会撑爆冷启动上下文并破坏 KV Prefix Cache；多套未划清边界的多代理实现与旧 Cowork 入口曾导致侧边栏项目被劫持、配置互相覆盖。收敛后既保证了开箱满能力与前缀缓存稳定，又防止后续功能在错误的多代理抽象上叠加重复实现。
