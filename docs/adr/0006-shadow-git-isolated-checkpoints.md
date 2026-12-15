---
status: accepted
---
# 0006. 使用独立 Shadow Git 仓库管理回合 Checkpoint，不触碰用户 `.git`

Equaxis 的回合级自动快照与一键回滚（`packages/sandbox/shadow-checkpoint.mjs` 与 Rust `checkpoint_engine`）在独立隔离的 Shadow Git 仓库中存储对象与 Diff（每 50 次触发 GC），非 Git 或受限目录回退至 `checkpoint-fallback.mjs`，绝不往用户工作区自己的 `.git` 写入临时 commit、tag 或 stash。

直接操作用户 `.git` 会在用户并行执行 `git rebase`、`stash` 或切分支时产生 `.git/index.lock` 锁冲突，还可能把实验性快照误推送到远端。独立 Shadow 仓库让高频自动快照对用户 Git 历史零侵入；代价是需在 Rust 层严格维护 `50 MiB` 单文件上限、叶节点符号链接保护与 `1 / 8 MiB` diff 截断防止大仓膨胀。
