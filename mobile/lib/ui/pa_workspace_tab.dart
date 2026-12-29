import 'dart:async';
import 'package:material_ui/material_ui.dart';
import '../state/pa_controller.dart';
import '../theme/equaxis_theme.dart';
import 'diff_screen.dart';
import 'files_screen.dart';

/// 移动端工作区页：统一聚合开发节点切换、项目上下文以及 Files / Git Diff 快捷入口
class PaWorkspaceTab extends StatelessWidget {
  const PaWorkspaceTab({
    super.key,
    required this.controller,
    required this.onOpenChat,
  });

  final PaController controller;
  final VoidCallback onOpenChat;

  @override
  Widget build(BuildContext context) {
    final p = EquaxisPalette.of(context);
    return AnimatedBuilder(
      animation: controller,
      builder: (context, _) {
        final nodes = controller.fleet.nodes;
        final current = controller.currentNode;
        final cwd = controller.currentCwd;

        return Scaffold(
          appBar: AppBar(
            titleSpacing: 12,
            title: Row(
              children: [
                const EquaxisMark(size: 18),
                const SizedBox(width: 8),
                Text(
                  '节点与工作区',
                  style: TextStyle(
                    fontSize: 15,
                    fontWeight: FontWeight.w600,
                    color: p.textStrong,
                  ),
                ),
              ],
            ),
          ),
          body: ListView(
            padding: const EdgeInsets.fromLTRB(12, 10, 12, 20),
            children: [
              // 快捷编码工作台入口
              Container(
                padding: const EdgeInsets.all(12),
                decoration: BoxDecoration(
                  color: p.surface,
                  borderRadius: BorderRadius.circular(kEquaxisCardRadius),
                  border: Border.all(color: p.borderSubtle),
                ),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Text(
                      current != null ? '当前节点：${current.name}' : '尚未连接执行节点',
                      style: TextStyle(
                        fontSize: 13.5,
                        fontWeight: FontWeight.w600,
                        color: p.textStrong,
                      ),
                    ),
                    const SizedBox(height: 4),
                    Text(
                      cwd.isNotEmpty ? cwd : '请先在线连接电脑节点并选择工作区',
                      maxLines: 2,
                      overflow: TextOverflow.ellipsis,
                      style: TextStyle(fontSize: 12, color: p.textSecondary),
                    ),
                    const SizedBox(height: 10),
                    Wrap(
                      spacing: 8,
                      runSpacing: 8,
                      children: [
                        FilledButton.tonalIcon(
                          key: const Key('pa_ws_open_files_btn'),
                          onPressed: current == null
                              ? null
                              : () {
                                  Navigator.of(context).push(
                                    MaterialPageRoute<void>(
                                      builder: (_) => FilesScreen(controller: controller),
                                    ),
                                  );
                                },
                          icon: const Icon(Icons.folder_open_outlined, size: 16),
                          label: const Text('浏览远端文件', style: TextStyle(fontSize: 12)),
                        ),
                        FilledButton.tonalIcon(
                          key: const Key('pa_ws_open_diff_btn'),
                          onPressed: current == null
                              ? null
                              : () {
                                  Navigator.of(context).push(
                                    MaterialPageRoute<void>(
                                      builder: (_) => DiffScreen(controller: controller),
                                    ),
                                  );
                                },
                          icon: const Icon(Icons.difference_outlined, size: 16),
                          label: const Text('Git 变更 Diff', style: TextStyle(fontSize: 12)),
                        ),
                        OutlinedButton.icon(
                          onPressed: onOpenChat,
                          icon: const Icon(Icons.chat_bubble_outline, size: 16),
                          label: const Text('返回对话', style: TextStyle(fontSize: 12)),
                        ),
                      ],
                    ),
                  ],
                ),
              ),
              const SizedBox(height: 14),

              // 节点列表
              Padding(
                padding: const EdgeInsets.only(left: 2, bottom: 6),
                child: Text(
                  '已绑定设备节点（${nodes.length}）',
                  style: TextStyle(
                    fontSize: 12,
                    fontWeight: FontWeight.w600,
                    color: p.textSecondary,
                  ),
                ),
              ),
              Material(
                color: p.surface,
                shape: RoundedRectangleBorder(
                  borderRadius: BorderRadius.circular(kEquaxisCardRadius),
                  side: BorderSide(color: p.borderSubtle),
                ),
                clipBehavior: Clip.antiAlias,
                child: nodes.isEmpty
                    ? Padding(
                        padding: const EdgeInsets.all(12),
                        child: Text(
                          '暂无在线节点。电脑端执行 equaxis pa start 后即可在手机端管理项目与文件。',
                          style: TextStyle(fontSize: 12, color: p.textMuted),
                        ),
                      )
                    : Column(
                        children: [
                          for (var i = 0; i < nodes.length; i++) ...[
                            if (i > 0) Divider(height: 1, color: p.borderSubtle),
                            ListTile(
                              dense: true,
                              selected: nodes[i].nodeId == controller.activeNodeId,
                              leading: Icon(
                                Icons.computer_outlined,
                                size: 18,
                                color: nodes[i].online ? p.ok : p.textMuted,
                              ),
                              title: Text(
                                nodes[i].name,
                                style: TextStyle(fontSize: 13, color: p.textPrimary),
                              ),
                              subtitle: Text(
                                '${nodes[i].online ? "在线" : "离线"} · ${nodes[i].projects.length} 个工作区',
                                style: TextStyle(fontSize: 11.5, color: p.textSecondary),
                              ),
                              trailing: nodes[i].nodeId == controller.activeNodeId
                                  ? Icon(Icons.check, size: 18, color: p.accent)
                                  : null,
                              onTap: () => unawaited(controller.selectNode(nodes[i].nodeId)),
                            ),
                          ],
                        ],
                      ),
              ),
            ],
          ),
        );
      },
    );
  }
}
