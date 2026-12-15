---
status: accepted
---
# 0001. 通过公开扩展契约集成上游 Pi 内核，不分叉源码

Equaxis 以 `@earendil-works/pi-coding-agent` / `pi-ai` / `pi-tui` 作为模型对话与工具循环底座，我们决定仅通过公开 CLI 启动器、Extension API 与 `.pi/extensions/contracts.json` 集成上游，不维护私有 Fork，并用 `scripts/check-pi-versions.mjs --strict-lockfile` 强制校验 `package.json`、锁文件与磁盘 `node_modules` 三件套版本一致。

分叉上游虽能短期改内部行为，但每次上游模型协议或 TUI 演进都会产生持续合并债务，还会让 Equaxis 真正的产品差异（微内核治理、五层沙箱、桌面工作台、评测与 PA 舰队）被淹没在同步冲突里。代价是扩展必须严格尊重上游生命周期时序（例如 `turn_end` 才拿到 `messageEntryId`、`provider.ts` 动态注册自定义网关），升级统一走 `npm run bump:pi` 并在 `contracts.json` 维护 `piRange`。
