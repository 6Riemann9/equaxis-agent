# Equaxis 后续优化建议与完成状态

基于当前仓库状态、pi-web 集成、架构减负和记忆系统实现，下面这份清单按优先级追踪各优化项的实际落地状态。

## 当前基线

已完成的基础设施：

- `src/memory-core.mjs` 与 `bridge/memory_bridge.py` 已支持记忆快照导出、CRUD、图谱查询与审计日志。
- `pi-web/app/api/memory/route.ts` 已提供读写记忆 API、3 秒短 TTL 缓存与 `limit`/`offset` 分页。
- `pi-web/components/MemoryDashboard.tsx` 与 `KnowledgeGraph.tsx` 已提供可视化面板与图谱交互。
- `pi-web/components/AppShell.tsx` 已挂载顶部入口，`.pi/extensions/pi-web.ts` 优先启动仓库构建产物。
- `.github/workflows/verify.yml` 已在 `ubuntu-latest` + `windows-latest` 双平台纳入 root 与 `pi-web` 的类型检查及测试。

## P0：可靠性与测试基线

### 1. ✅（0.3.8 已完成）给 pi-web 启动链路加更明确的健康检查

涉及文件：

- `.pi/extensions/pi-web.ts`
- `pi-web/app/api/home/route.ts`

已落地：启动探活校验与构建缺失/版本不符/桥接失败分类报错。

### 2. ✅（v0.5 对齐）把现有测试失败拆成可修复的基线问题

涉及文件：

- `pi-web/components/*`
- `pi-web/lib/*`
- `.github/workflows/verify.yml`

已落地：修复组件单测缺失 `I18nProvider` 包裹及 Windows 无 symlink 权限导致的 `EPERM` 假失败，使 `npm --prefix pi-web test` 达到 0 失败并接入双平台 CI 门禁。

### 3. ✅（0.3.8 已完成）给 memory API 加缓存和分页边界

涉及文件：

- `pi-web/app/api/memory/route.ts`
- `src/memory-core.mjs`
- `bridge/memory_bridge.py`
- `pi-web/components/MemoryDashboard.tsx`

已落地：500 条分页上限（`limit`/`offset`）、全库独立计数与 3 秒短 TTL 快照缓存（写操作后自动失效）。

## P1：可维护性、可观测性与治理

### 4. ✅（0.3.8 已完成，v0.5 增强）给记忆系统补审计和变更历史

涉及文件：

- `src/memory-core.mjs`
- `bridge/memory_bridge.py`
- `pi-web/components/MemoryDashboard.tsx`
- `docs/MEMORY.md`

已落地：`remember` / `update` / `delete` / `add_fact` 均追加写入 `<rootDir>/audit.jsonl`（2 MiB 轮转），支持 `audit_log` 分页查询、Activity 面板展示及 `rollback` 恢复入口。

### 5. ✅（v0.5 对齐）给知识图谱加更清晰的实体钻取

涉及文件：

- `src/memory-core.mjs`
- `pi-web/app/api/memory/route.ts`
- `pi-web/components/KnowledgeGraph.tsx`

已落地：支持实体全库钻取（入边/出边三元组、置信度、邻接实体跳转、关联记忆）、predicate 过滤与全库/页内最短路径追踪。

### 6. ✅（v0.5 已完成）把 memory 默认配置显式化

涉及文件：

- `.pi/equaxis.json`
- `src/equaxis-config.mjs`
- `docs/MEMORY.md`

已落地：显式定义 `defaultWing: "equaxis"`、`defaultRoom: "general"`、默认 `hall: "hall_general"`、`wing`/`room` 字符集正则 `/^[a-zA-Z0-9_-]{1,64}$/`、6 类 `hall` 枚举归类标准与审计/回滚规范。

## P1：pi-web 体验与产物隔离

### 7. ✅（v0.5 对齐）给记忆入口加更直接的发现路径

涉及文件：

- `pi-web/components/AppShell.tsx`

已落地：增加全局快捷键 `Ctrl/Cmd+Shift+M` 切换 Memory Atlas，并在 `cwd` 为空时提供清晰引导态而非仅禁用按钮。

### 8. 🔄（部分完成 / 持续维护）减少 source cache 与根仓库的混淆

涉及文件：

- `.pi/extensions/pi-web.ts`
- `pi-web/`

现状说明：`.pi/extensions/pi-web.ts` 已优先定位仓库内 `pi-web/` 构建产物；当仓库本地未执行 `npm --prefix pi-web run build` 时才需要显式构建，文档与脚本已区分源码区与 `.next` 构建产物区（构建产物禁止提交入库）。

## P2：写操作与端到端验证

### 9. ✅（已完成并补齐回滚）给记忆面板加入写操作

已落地：`MemoryDashboard` 已支持内联编辑 drawer、修改 `wing`/`room`/`hall`、二次确认删除、表单新增，并在审计快照基础上补齐了回滚机制。

### 10. ✅（已完成并接入跨平台 CI）给 Equaxis 增加一条完整 smoke 测试链

涉及文件：

- `scripts/smoke-piweb.mjs`
- `tests/pi-web-smoke.test.mjs`
- `.github/workflows/verify.yml`

已落地：`npm run smoke:web` 覆盖 pi-web 启动、首页、session 列表与 `/api/memory` 探测（跨 Windows/Linux 兼容），同时 `verify.yml` 在 `ubuntu-latest` 与 `windows-latest` 执行 root 与 `pi-web` 双端验证。

## 后续建议方向

当前清单 1–10 项核心能力均已收口，后续仅需持续跟踪：

1. 将 `.pi/runtime/source-cache/` 等历史遗留缓存提示与 `pi-web` 本地构建检查进一步简化为单一自检提示。
2. 结合 `docs/SECURITY_AUDIT_REPORT.md` 中的应用层信任边界说明，在生产环境按需叠加 OS 级沙箱（`bwrap` / 容器）执行高风险工作负载。
