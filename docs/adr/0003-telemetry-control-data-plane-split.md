---
status: accepted
---
# 0003. 遥测控制面与对话数据面物理分离，脱敏边界设在跨界导出时刻

我们决定让 `events.jsonl` 保持严格的 Metadata-Only（默认 `5 MiB × 5` 轮转，仅存延迟、Token、成本、错误、Prefix 稳定率与 `turn_end` 采集的精确 `entryId` 指针），而完整用户输入、Thinking 与工具 I/O 继续留在 `0o600` 权限的本机 `sessions/*.jsonl` 中且不做破坏性脱敏；当数据跨出本地会话边界（转存 `eval-snapshots/` 回归用例、导出诊断包、写入长期记忆、Teleport 或远端 OTLP）时，再强制执行 Copy-on-Save 与 `full` 级别脱敏。

Equaxis 默认开启高思考预算，单次重度编码任务正文可达 `1–1.5 MB`，直接内联进 `events.jsonl` 会在多 Swarm 并发下迅速冲穿 25 MB 归档并引发无锁轮转竞态；若对本地 `sessions/*.jsonl` 做破坏性脱敏，多轮编码上下文恢复则会失效。该分界同时保住了排障可追溯、多轮可恢复与默认零源码外泄底线。
