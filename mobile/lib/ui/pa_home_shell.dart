import 'dart:async';
import 'package:material_ui/material_ui.dart';
import '../platform/pa_platform_bridge.dart';
import '../state/pa_controller.dart';
import '../state/pa_personal_store.dart';
import '../theme/equaxis_theme.dart';
import 'chat_screen.dart';
import 'pa_inbox_tab.dart';
import 'pa_workspace_tab.dart';

/// 移动端 PA-First 三栏外壳：对话（默认首页）/ 收件箱（个人提醒、待办、审批与系统分享）/ 工作区（节点、文件与 Diff）
class PaHomeShell extends StatefulWidget {
  const PaHomeShell({
    super.key,
    required this.controller,
    required this.personalStore,
    required this.platformBridge,
  });

  final PaController controller;
  final PaPersonalStore personalStore;
  final PaPlatformBridge platformBridge;

  @override
  State<PaHomeShell> createState() => _PaHomeShellState();
}

class _PaHomeShellState extends State<PaHomeShell> {
  int _tabIndex = 0;

  void _switchToChat() {
    if (_tabIndex != 0) {
      setState(() => _tabIndex = 0);
    }
  }

  Future<void> _sendTextToChat(String text) async {
    await widget.controller.injectTextToDraft(
      text,
      notice: '已将内容填入对话草稿',
    );
    widget.personalStore.dismissLatestCapturedShare();
    if (!mounted) return;
    _switchToChat();
  }

  @override
  Widget build(BuildContext context) {
    final p = EquaxisPalette.of(context);
    return AnimatedBuilder(
      animation: Listenable.merge([widget.controller, widget.personalStore]),
      builder: (context, _) {
        final inboxBadgeCount =
            widget.controller.currentApprovals.length + widget.personalStore.unreadInboxCount;
        final latestShare = widget.personalStore.latestCapturedShare;

        return Scaffold(
          body: Column(
            children: [
              if (latestShare != null)
                Material(
                  color: p.accent.withValues(alpha: 0.14),
                  child: SafeArea(
                    bottom: false,
                    child: Padding(
                      padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 6),
                      child: Row(
                        children: [
                          Icon(Icons.share_outlined, size: 16, color: p.accent),
                          const SizedBox(width: 6),
                          Expanded(
                            child: Text(
                              '已收到系统分享：${latestShare.displayTitle}',
                              maxLines: 1,
                              overflow: TextOverflow.ellipsis,
                              style: TextStyle(fontSize: 12, color: p.textStrong),
                            ),
                          ),
                          TextButton(
                            key: const Key('pa_share_to_chat_btn'),
                            style: TextButton.styleFrom(
                              visualDensity: VisualDensity.compact,
                              padding: const EdgeInsets.symmetric(horizontal: 6),
                            ),
                            onPressed: () {
                              final text = latestShare.displayBody.isNotEmpty
                                  ? '${latestShare.displayTitle}\n${latestShare.displayBody}'
                                  : latestShare.displayTitle;
                              unawaited(_sendTextToChat(text));
                            },
                            child: const Text('发往对话', style: TextStyle(fontSize: 12)),
                          ),
                          IconButton(
                            tooltip: '关闭提示',
                            visualDensity: VisualDensity.compact,
                            onPressed: widget.personalStore.dismissLatestCapturedShare,
                            icon: Icon(Icons.close, size: 16, color: p.textSecondary),
                          ),
                        ],
                      ),
                    ),
                  ),
                ),
              Expanded(
                child: IndexedStack(
                  index: _tabIndex,
                  children: [
                    ChatScreen(
                      controller: widget.controller,
                      platformBridge: widget.platformBridge,
                    ),
                    PaInboxTab(
                      controller: widget.controller,
                      personalStore: widget.personalStore,
                      onOpenChat: _switchToChat,
                      onSendTextToChat: _sendTextToChat,
                    ),
                    PaWorkspaceTab(
                      controller: widget.controller,
                      onOpenChat: _switchToChat,
                    ),
                  ],
                ),
              ),
            ],
          ),
          bottomNavigationBar: NavigationBar(
            key: const Key('pa_bottom_nav'),
            height: 60,
            backgroundColor: p.chrome,
            indicatorColor: p.accent.withValues(alpha: 0.18),
            selectedIndex: _tabIndex,
            onDestinationSelected: (idx) {
              if (idx != _tabIndex) {
                setState(() => _tabIndex = idx);
              }
            },
            destinations: [
              const NavigationDestination(
                key: Key('pa_nav_chat'),
                icon: Icon(Icons.chat_bubble_outline),
                selectedIcon: Icon(Icons.chat_bubble),
                label: '对话',
              ),
              NavigationDestination(
                key: const Key('pa_nav_inbox'),
                icon: inboxBadgeCount > 0
                    ? Badge.count(
                        count: inboxBadgeCount,
                        child: const Icon(Icons.inbox_outlined),
                      )
                    : const Icon(Icons.inbox_outlined),
                selectedIcon: inboxBadgeCount > 0
                    ? Badge.count(
                        count: inboxBadgeCount,
                        child: const Icon(Icons.inbox),
                      )
                    : const Icon(Icons.inbox),
                label: '收件箱',
              ),
              const NavigationDestination(
                key: Key('pa_nav_workspace'),
                icon: Icon(Icons.folder_outlined),
                selectedIcon: Icon(Icons.folder),
                label: '工作区',
              ),
            ],
          ),
        );
      },
    );
  }
}
