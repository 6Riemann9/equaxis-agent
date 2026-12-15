---
status: accepted
---
# 0002. 纯 Node 四层文件记忆与内置 SQLite FTS5，移除 Python 与向量库依赖

Equaxis 的长期记忆（`packages/memory/`）采用纯 Node ESM 四层文件架构（`MEMORY.md` / `notes/` / `wiki/` / `transcripts/` + 双语 BM25 + 离线 Dreaming），桌面端历史全文检索采用 Node 内置 `node:sqlite` 的 FTS5 `trigram`（`< 3` 字符自动退回 `LIKE`，受限环境降级 `.json`），并彻底移除了早期的 Python `bridge/` 与 `vendor/agent-memory/`。

引入 Python 运行时或外部向量数据库在 Windows/macOS/Linux 桌面端分发时会带来严重的环境脆弱性、打包体积膨胀和版本冲突，且向量黑盒难审计、难用 Git 或文本编辑器直接核查。纯文件 + 内置 SQLite 让零依赖开箱即用、100% 本地隐私与 `lstatSync` 路径牢笼成为现实；代价是需自行维护中英停用词、BM25 门控与 `sideQuery` 精排来控制召回质量。
