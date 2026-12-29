import 'dart:async';
import 'package:material_ui/material_ui.dart';
import '../models/pa_handoff_parser.dart';
import '../models/pa_personal_models.dart';
import '../state/pa_controller.dart';
import '../state/pa_personal_store.dart';
import '../theme/equaxis_theme.dart';

/// 移动端 PA-First 收件箱页：展示主节点在线/休眠边界、在线待审批、跨会话待办、本地闹钟提醒与 Share Intent 捕获
class PaInboxTab extends StatefulWidget {
  const PaInboxTab({
    super.key,
    required this.controller,
    required this.personalStore,
    required this.onOpenChat,
    required this.onSendTextToChat,
  });

  final PaController controller;
  final PaPersonalStore personalStore;
  final VoidCallback onOpenChat;
  final Future<void> Function(String text) onSendTextToChat;

  @override
  State<PaInboxTab> createState() => _PaInboxTabState();
}

class _PaInboxTabState extends State<PaInboxTab> {
  final _captureCtrl = TextEditingController();
  bool _voiceBusy = false;

  @override
  void dispose() {
    _captureCtrl.dispose();
    super.dispose();
  }

  Future<void> _captureVoice() async {
    if (_voiceBusy) return;
    setState(() => _voiceBusy = true);
    try {
      final res = await widget.personalStore.platform.requestVoiceTranscript(
        prompt: '请说出待办、提醒或速记内容',
      );
      if (!mounted) return;
      if (res.ok && res.transcript.isNotEmpty) {
        final cur = _captureCtrl.text.trim();
        _captureCtrl.text = cur.isEmpty ? res.transcript : '$cur ${res.transcript}';
        _captureCtrl.selection = TextSelection.collapsed(offset: _captureCtrl.text.length);
      } else if (res.error != null && res.error!.isNotEmpty) {
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(content: Text(res.error!), duration: const Duration(seconds: 2)),
        );
      }
    } finally {
      if (mounted) setState(() => _voiceBusy = false);
    }
  }

  Future<void> _submitTodo() async {
    final text = _captureCtrl.text.trim();
    if (text.isEmpty) return;
    await widget.personalStore.addTodo(text);
    _captureCtrl.clear();
  }

  Future<void> _submitReminder15m() async {
    final text = _captureCtrl.text.trim();
    if (text.isEmpty) return;
    final fireAt = DateTime.now().add(const Duration(minutes: 15));
    await widget.personalStore.addReminder(title: text, fireAt: fireAt);
    _captureCtrl.clear();
  }

  Future<void> _submitNote() async {
    final text = _captureCtrl.text.trim();
    if (text.isEmpty) return;
    await widget.personalStore.addLocalNote(text);
    _captureCtrl.clear();
  }

  Future<void> _openSyncKeyDialog() async {
    final keyCtrl = TextEditingController();
    final idCtrl = TextEditingController(text: widget.personalStore.syncKeyId);
    await showDialog<void>(
      context: context,
      builder: (ctx) {
        return AlertDialog(
          title: const Text('配置个人端到端同步密钥'),
          content: SingleChildScrollView(
            child: Column(
              mainAxisSize: MainAxisSize.min,
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                const Text(
                  '同步密钥仅保存在本机，用于解密 Relay 转发的 AES-256-GCM 个人快照；Relay 无法查看明文。',
                  style: TextStyle(fontSize: 12),
                ),
                const SizedBox(height: 10),
                TextField(
                  controller: idCtrl,
                  decoration: const InputDecoration(
                    labelText: 'Key ID（如 pk_xxxx）',
                  ),
                ),
                const SizedBox(height: 8),
                TextField(
                  controller: keyCtrl,
                  obscureText: true,
                  decoration: const InputDecoration(
                    labelText: '32 字节 Base64 同步密钥',
                  ),
                ),
              ],
            ),
          ),
          actions: [
            if (widget.personalStore.hasSyncKey)
              TextButton(
                onPressed: () async {
                  await widget.personalStore.clearSyncKey();
                  if (ctx.mounted) Navigator.of(ctx).pop();
                },
                child: const Text('清除密钥'),
              ),
            TextButton(
              onPressed: () => Navigator.of(ctx).pop(),
              child: const Text('取消'),
            ),
            FilledButton(
              onPressed: () async {
                final ok = await widget.personalStore.configureSyncKey(
                  keyB64: keyCtrl.text,
                  keyId: idCtrl.text,
                );
                if (ok && ctx.mounted) Navigator.of(ctx).pop();
              },
              child: const Text('保存并同步'),
            ),
          ],
        );
      },
    );
    keyCtrl.dispose();
    idCtrl.dispose();
  }

  String _formatTime(String iso) {
    final dt = DateTime.tryParse(iso)?.toLocal();
    if (dt == null) return iso;
    String pad(int n) => n.toString().padLeft(2, '0');
    return '${pad(dt.month)}-${pad(dt.day)} ${pad(dt.hour)}:${pad(dt.minute)}';
  }

  @override
  Widget build(BuildContext context) {
    final p = EquaxisPalette.of(context);
    return AnimatedBuilder(
      animation: Listenable.merge([widget.controller, widget.personalStore]),
      builder: (context, _) {
        final store = widget.personalStore;
        final ctrl = widget.controller;
        final online = store.isPrimaryReachable;
        final approvals = ctrl.currentApprovals;
        final todos = store.todos;
        final reminders = store.reminders.where((r) => r.status != 'cancelled').toList();
        final inboxItems = store.inbox;

        return Scaffold(
          appBar: AppBar(
            titleSpacing: 12,
            title: Row(
              children: [
                const EquaxisMark(size: 18),
                const SizedBox(width: 8),
                Text(
                  '个人收件箱',
                  style: TextStyle(
                    fontSize: 15,
                    fontWeight: FontWeight.w600,
                    color: p.textStrong,
                  ),
                ),
              ],
            ),
            actions: [
              IconButton(
                key: const Key('pa_inbox_key_btn'),
                tooltip: store.hasSyncKey ? '已配置 E2E 同步密钥' : '配置 E2E 同步密钥',
                onPressed: _openSyncKeyDialog,
                icon: Icon(
                  store.hasSyncKey ? Icons.verified_user_outlined : Icons.vpn_key_outlined,
                  size: 20,
                  color: store.hasSyncKey ? p.ok : p.textSecondary,
                ),
              ),
            ],
          ),
          body: ListView(
            padding: const EdgeInsets.fromLTRB(12, 10, 12, 20),
            children: [
              // 1. 主节点在线/休眠三态能力边界横幅
              Container(
                key: const Key('pa_inbox_status_banner'),
                padding: const EdgeInsets.all(10),
                decoration: BoxDecoration(
                  color: (online ? p.ok : p.warn).withValues(alpha: 0.12),
                  borderRadius: BorderRadius.circular(kEquaxisCardRadius),
                  border: Border.all(color: (online ? p.ok : p.warn).withValues(alpha: 0.35)),
                ),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Row(
                      children: [
                        Icon(
                          online ? Icons.cloud_done_outlined : Icons.bedtime_outlined,
                          size: 16,
                          color: online ? p.ok : p.warn,
                        ),
                        const SizedBox(width: 6),
                        Expanded(
                          child: Text(
                            online
                                ? '主节点在线 · 完整 PA 能力与实时审批可用'
                                : '主节点离线 / 休眠 · 离线可用模式',
                            style: TextStyle(
                              fontSize: 12.5,
                              fontWeight: FontWeight.w600,
                              color: p.textStrong,
                            ),
                          ),
                        ),
                      ],
                    ),
                    const SizedBox(height: 4),
                    Text(
                      online
                          ? '待同步低风险操作 ${store.offlineOps.length} 条 · E2E ${store.hasSyncKey ? "已解锁 (${store.syncKeyId})" : "本地模式"}'
                          : '手机可继续记事、查缓存、按时触发本机闹钟；远程 Agent 任务与高危审批待主节点唤醒后执行（待同步 ${store.offlineOps.length} 条）。',
                      style: TextStyle(fontSize: 11.5, color: p.textSecondary),
                    ),
                    if (store.lastSyncError.isNotEmpty) ...[
                      const SizedBox(height: 4),
                      Text(
                        store.lastSyncError,
                        style: TextStyle(fontSize: 11.5, color: p.danger),
                      ),
                    ],
                    if (reminders.any((r) => r.alarmScheduled && !r.alarmExact)) ...[
                      const SizedBox(height: 4),
                      Text(
                        '提示：当前部分本地提醒因 Android 精确闹钟权限未开启处于省电近似触发模式，可在系统「闹钟和提醒」权限中为 Equaxis 授权以获得 Doze 下准点唤醒。',
                        key: const Key('pa_inbox_exact_alarm_hint'),
                        style: TextStyle(fontSize: 11, color: p.warn),
                      ),
                    ],
                  ],
                ),
              ),
              const SizedBox(height: 12),

              // 2. 在线高危审批聚合区（仅在线可见/可操作，严禁离线排队）
              if (approvals.isNotEmpty) ...[
                Container(
                  key: const Key('pa_inbox_approvals_section'),
                  padding: const EdgeInsets.all(10),
                  decoration: BoxDecoration(
                    color: p.danger.withValues(alpha: 0.10),
                    borderRadius: BorderRadius.circular(kEquaxisCardRadius),
                    border: Border.all(color: p.danger.withValues(alpha: 0.4)),
                  ),
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Row(
                        children: [
                          Icon(Icons.gpp_maybe_outlined, size: 16, color: p.danger),
                          const SizedBox(width: 6),
                          Expanded(
                            child: Text(
                              '待确认高危审批（${approvals.length}）· 仅在线执行',
                              style: TextStyle(
                                fontSize: 12.5,
                                fontWeight: FontWeight.w600,
                                color: p.danger,
                              ),
                            ),
                          ),
                          TextButton(
                            onPressed: widget.onOpenChat,
                            child: const Text('去对话处理', style: TextStyle(fontSize: 12)),
                          ),
                        ],
                      ),
                      for (final a in approvals.take(3))
                        Padding(
                          padding: const EdgeInsets.only(top: 4),
                          child: Text(
                            '• [${a.toolName}] ${a.summary.isNotEmpty ? a.summary : a.id}',
                            maxLines: 2,
                            overflow: TextOverflow.ellipsis,
                            style: TextStyle(fontSize: 12, color: p.textPrimary),
                          ),
                        ),
                    ],
                  ),
                ),
                const SizedBox(height: 12),
              ],

              // 3. 语音 + 文字快速捕获区
              Container(
                padding: const EdgeInsets.all(10),
                decoration: BoxDecoration(
                  color: p.surface,
                  borderRadius: BorderRadius.circular(kEquaxisCardRadius),
                  border: Border.all(color: p.borderSubtle),
                ),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Row(
                      children: [
                        Expanded(
                          child: TextField(
                            key: const Key('pa_inbox_quick_input'),
                            controller: _captureCtrl,
                            minLines: 1,
                            maxLines: 3,
                            decoration: const InputDecoration(
                              hintText: '速记待办、提醒或收件箱灵感…',
                              isDense: true,
                            ),
                          ),
                        ),
                        const SizedBox(width: 6),
                        IconButton(
                          key: const Key('pa_inbox_voice_btn'),
                          tooltip: '语音速记',
                          onPressed: _voiceBusy ? null : _captureVoice,
                          style: IconButton.styleFrom(
                            backgroundColor: p.accent.withValues(alpha: 0.14),
                          ),
                          icon: Icon(
                            _voiceBusy ? Icons.graphic_eq : Icons.mic_none,
                            size: 18,
                            color: p.accent,
                          ),
                        ),
                      ],
                    ),
                    const SizedBox(height: 8),
                    Wrap(
                      spacing: 6,
                      runSpacing: 6,
                      children: [
                        FilledButton.tonal(
                          key: const Key('pa_inbox_add_todo_btn'),
                          onPressed: _submitTodo,
                          style: FilledButton.styleFrom(
                            visualDensity: VisualDensity.compact,
                            shape: RoundedRectangleBorder(
                              borderRadius: BorderRadius.circular(kEquaxisCtrlRadius),
                            ),
                          ),
                          child: const Text('加待办', style: TextStyle(fontSize: 12)),
                        ),
                        FilledButton.tonal(
                          key: const Key('pa_inbox_add_rem_btn'),
                          onPressed: _submitReminder15m,
                          style: FilledButton.styleFrom(
                            visualDensity: VisualDensity.compact,
                            shape: RoundedRectangleBorder(
                              borderRadius: BorderRadius.circular(kEquaxisCtrlRadius),
                            ),
                          ),
                          child: const Text('15分后本地提醒', style: TextStyle(fontSize: 12)),
                        ),
                        OutlinedButton(
                          key: const Key('pa_inbox_add_note_btn'),
                          onPressed: _submitNote,
                          style: OutlinedButton.styleFrom(
                            visualDensity: VisualDensity.compact,
                            shape: RoundedRectangleBorder(
                              borderRadius: BorderRadius.circular(kEquaxisCtrlRadius),
                            ),
                          ),
                          child: const Text('存收件箱', style: TextStyle(fontSize: 12)),
                        ),
                      ],
                    ),
                  ],
                ),
              ),
              const SizedBox(height: 14),

              // 4. 本地闹钟提醒区
              _sectionHeader('本地提醒（${store.scheduledReminderCount} 待触发）', p),
              Container(
                key: const Key('pa_inbox_reminders_section'),
                decoration: BoxDecoration(
                  color: p.surface,
                  borderRadius: BorderRadius.circular(kEquaxisCardRadius),
                  border: Border.all(color: p.borderSubtle),
                ),
                child: reminders.isEmpty
                    ? Padding(
                        padding: const EdgeInsets.all(12),
                        child: Text(
                          '暂无提醒，创建的提醒会自动挂载 Android 本机闹钟。',
                          style: TextStyle(fontSize: 12, color: p.textMuted),
                        ),
                      )
                    : Column(
                        children: [
                          for (var i = 0; i < reminders.length; i++) ...[
                            if (i > 0) Divider(height: 1, color: p.borderSubtle),
                            _buildReminderRow(reminders[i], p),
                          ],
                        ],
                      ),
              ),
              const SizedBox(height: 14),

              // 5. 跨会话个人待办区
              _sectionHeader('个人待办（${store.openTodoCount} 未完成）', p),
              Material(
                key: const Key('pa_inbox_todos_section'),
                color: p.surface,
                shape: RoundedRectangleBorder(
                  borderRadius: BorderRadius.circular(kEquaxisCardRadius),
                  side: BorderSide(color: p.borderSubtle),
                ),
                clipBehavior: Clip.antiAlias,
                child: todos.isEmpty
                    ? Padding(
                        padding: const EdgeInsets.all(12),
                        child: Text(
                          '暂无待办，随时可离线新增并在主节点上线后自动幂等同步。',
                          style: TextStyle(fontSize: 12, color: p.textMuted),
                        ),
                      )
                    : Column(
                        children: [
                          for (var i = 0; i < todos.length; i++) ...[
                            if (i > 0) Divider(height: 1, color: p.borderSubtle),
                            CheckboxListTile(
                              dense: true,
                              controlAffinity: ListTileControlAffinity.leading,
                              value: todos[i].isDone,
                              onChanged: (_) => unawaited(store.toggleTodo(todos[i].id)),
                              title: Text(
                                todos[i].title,
                                style: TextStyle(
                                  fontSize: 13,
                                  color: todos[i].isDone ? p.textMuted : p.textPrimary,
                                  decoration:
                                      todos[i].isDone ? TextDecoration.lineThrough : null,
                                ),
                              ),
                            ),
                          ],
                        ],
                      ),
              ),
              const SizedBox(height: 14),

              // 6. 收件箱与 Share Intent 捕获区
              _sectionHeader('收件箱与系统分享（${store.unreadInboxCount} 未读）', p),
              Container(
                key: const Key('pa_inbox_items_section'),
                decoration: BoxDecoration(
                  color: p.surface,
                  borderRadius: BorderRadius.circular(kEquaxisCardRadius),
                  border: Border.all(color: p.borderSubtle),
                ),
                child: inboxItems.isEmpty
                    ? Padding(
                        padding: const EdgeInsets.all(12),
                        child: Text(
                          '通过其他 App 的系统「分享」发送链接、文章或截图到这里，可一键发往对话处理。',
                          style: TextStyle(fontSize: 12, color: p.textMuted),
                        ),
                      )
                    : Column(
                        children: [
                          for (var i = 0; i < inboxItems.length; i++) ...[
                            if (i > 0) Divider(height: 1, color: p.borderSubtle),
                            _buildInboxRow(inboxItems[i], p),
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

  Widget _sectionHeader(String title, EquaxisPalette p) {
    return Padding(
      padding: const EdgeInsets.only(left: 2, bottom: 6),
      child: Text(
        title,
        style: TextStyle(
          fontSize: 12,
          fontWeight: FontWeight.w600,
          color: p.textSecondary,
        ),
      ),
    );
  }

  Widget _buildReminderRow(PaPersonalReminder rem, EquaxisPalette p) {
    final store = widget.personalStore;
    return Padding(
      padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 8),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Row(
            children: [
              Icon(
                rem.isScheduled ? Icons.alarm : Icons.check_circle_outline,
                size: 16,
                color: rem.isScheduled ? p.accent : p.ok,
              ),
              const SizedBox(width: 6),
              Expanded(
                child: Text(
                  rem.title,
                  style: TextStyle(
                    fontSize: 13,
                    fontWeight: FontWeight.w500,
                    color: p.textPrimary,
                  ),
                ),
              ),
              Text(
                _formatTime(rem.fireAt),
                style: TextStyle(fontSize: 11.5, color: p.textMuted),
              ),
            ],
          ),
          const SizedBox(height: 6),
          Wrap(
            spacing: 6,
            runSpacing: 4,
            crossAxisAlignment: WrapCrossAlignment.center,
            children: [
              Container(
                padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 2),
                decoration: BoxDecoration(
                  color: (rem.alarmScheduled ? p.ok : p.textMuted).withValues(alpha: 0.12),
                  borderRadius: BorderRadius.circular(99),
                ),
                child: Text(
                  rem.alarmScheduled
                      ? (rem.alarmExact ? '本机精确闹钟已挂载' : '本机闹钟已挂载')
                      : (rem.isScheduled ? '本地队列待挂载' : '已确认'),
                  style: TextStyle(
                    fontSize: 10.5,
                    color: rem.alarmScheduled ? p.ok : p.textSecondary,
                  ),
                ),
              ),
              if (rem.isScheduled) ...[
                TextButton(
                  style: TextButton.styleFrom(
                    visualDensity: VisualDensity.compact,
                    padding: const EdgeInsets.symmetric(horizontal: 6),
                  ),
                  onPressed: () => unawaited(store.snoozeReminder(rem.id)),
                  child: const Text('推迟15分', style: TextStyle(fontSize: 11.5)),
                ),
                TextButton(
                  style: TextButton.styleFrom(
                    visualDensity: VisualDensity.compact,
                    padding: const EdgeInsets.symmetric(horizontal: 6),
                  ),
                  onPressed: () => unawaited(store.ackReminder(rem.id)),
                  child: const Text('已收到', style: TextStyle(fontSize: 11.5)),
                ),
                TextButton(
                  style: TextButton.styleFrom(
                    visualDensity: VisualDensity.compact,
                    padding: const EdgeInsets.symmetric(horizontal: 6),
                  ),
                  onPressed: () => unawaited(store.cancelReminder(rem.id)),
                  child: Text('取消', style: TextStyle(fontSize: 11.5, color: p.danger)),
                ),
              ],
            ],
          ),
        ],
      ),
    );
  }

  Future<void> _launchHandoff(PaAppHandoffLink link) async {
    final res = await widget.personalStore.platform.launchAppHandoff(
      deepLink: link.deepLink,
      webUrl: link.webUrl,
    );
    if (!mounted) return;
    final msg = res.ok
        ? (res.launched == 'web' ? '已回退打开网页版：${link.label}' : '已唤起 ${link.label}')
        : '无法打开 ${link.label}：${res.error ?? '未安装或协议受限'}';
    ScaffoldMessenger.of(context).showSnackBar(
      SnackBar(content: Text(msg), duration: const Duration(seconds: 2)),
    );
  }

  Widget _buildInboxRow(PaPersonalInboxItem item, EquaxisPalette p) {
    final store = widget.personalStore;
    final sourceLabel = switch (item.source) {
      'share_intent' => '系统分享',
      'deep_link' => '深度链接',
      'digest' => '简报',
      _ => '本地捕获',
    };
    final sendPayload = item.body.isNotEmpty ? '${item.title}\n${item.body}' : item.title;
    final handoffLinks = extractAppHandoffLinks(sendPayload);

    return Padding(
      padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 8),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Row(
            children: [
              Container(
                padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 1),
                decoration: BoxDecoration(
                  color: (item.isUnread ? p.accent : p.textMuted).withValues(alpha: 0.14),
                  borderRadius: BorderRadius.circular(99),
                ),
                child: Text(
                  sourceLabel,
                  style: TextStyle(
                    fontSize: 10.5,
                    color: item.isUnread ? p.accent : p.textSecondary,
                  ),
                ),
              ),
              const SizedBox(width: 6),
              Expanded(
                child: Text(
                  item.title,
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: TextStyle(
                    fontSize: 13,
                    fontWeight: item.isUnread ? FontWeight.w600 : FontWeight.w400,
                    color: p.textPrimary,
                  ),
                ),
              ),
            ],
          ),
          if (item.body.isNotEmpty) ...[
            const SizedBox(height: 4),
            Text(
              item.body,
              maxLines: 3,
              overflow: TextOverflow.ellipsis,
              style: TextStyle(fontSize: 12, color: p.textSecondary),
            ),
          ],
          const SizedBox(height: 4),
          Wrap(
            spacing: 6,
            children: [
              for (final link in handoffLinks)
                OutlinedButton.icon(
                  key: Key('pa_inbox_handoff_${link.scheme}'),
                  style: OutlinedButton.styleFrom(
                    visualDensity: VisualDensity.compact,
                    padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 2),
                    side: BorderSide(color: p.accent.withValues(alpha: 0.45)),
                  ),
                  onPressed: () => unawaited(_launchHandoff(link)),
                  icon: Icon(Icons.open_in_new, size: 13, color: p.accent),
                  label: Text(link.label, style: TextStyle(fontSize: 11.5, color: p.accent)),
                ),
              TextButton(
                style: TextButton.styleFrom(
                  visualDensity: VisualDensity.compact,
                  padding: const EdgeInsets.symmetric(horizontal: 6),
                ),
                onPressed: () => unawaited(widget.onSendTextToChat(sendPayload)),
                child: const Text('发往对话', style: TextStyle(fontSize: 11.5)),
              ),
              if (item.isUnread)
                TextButton(
                  style: TextButton.styleFrom(
                    visualDensity: VisualDensity.compact,
                    padding: const EdgeInsets.symmetric(horizontal: 6),
                  ),
                  onPressed: () => unawaited(store.markInboxRead(item.id)),
                  child: const Text('标为已读', style: TextStyle(fontSize: 11.5)),
                ),
              TextButton(
                style: TextButton.styleFrom(
                  visualDensity: VisualDensity.compact,
                  padding: const EdgeInsets.symmetric(horizontal: 6),
                ),
                onPressed: () => unawaited(store.archiveInboxItem(item.id)),
                child: Text('归档', style: TextStyle(fontSize: 11.5, color: p.textMuted)),
              ),
            ],
          ),
        ],
      ),
    );
  }
}
