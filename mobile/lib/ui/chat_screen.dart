import 'dart:async';
import 'dart:math' as math;
import 'package:material_ui/material_ui.dart';
import '../models/pa_handoff_parser.dart';
import '../models/pa_protocol.dart';
import '../platform/pa_platform_bridge.dart';
import '../state/pa_controller.dart';
import '../theme/equaxis_theme.dart';
import '../transport/pa_transport.dart';
import 'diff_screen.dart';
import 'files_screen.dart';

part 'chat_screen_drawer.dart';

class ChatScreen extends StatefulWidget {
  const ChatScreen({
    super.key,
    required this.controller,
    this.platformBridge,
  });
  final PaController controller;
  final PaPlatformBridge? platformBridge;

  @override
  State<ChatScreen> createState() => _ChatScreenState();
}

class _ChatScreenState extends State<ChatScreen> with WidgetsBindingObserver {
  final _promptCtrl = TextEditingController();
  final _searchCtrl = TextEditingController();
  final _scrollCtrl = ScrollController();
  final Map<String, TextEditingController> _askInputs = {};
  final Set<String> _expandedTools = {};
  final Set<String> _expandedThink = {};

  Timer? _draftDebounce;
  bool _followBottom = true;
  bool _sending = false;
  bool _voiceBusy = false;
  int _lastMsgCount = 0;
  int _lastDraftInjectVersion = 0;
  int _lastAuthGen = 0;
  String _lastDraftKey = '';

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    _lastAuthGen = widget.controller.authGen;
    _lastDraftKey = widget.controller.currentDraftContextKey;
    _lastDraftInjectVersion = widget.controller.draftInjectVersion;
    _promptCtrl.text = widget.controller.currentDraftText;
    _scrollCtrl.addListener(_handleScroll);
    widget.controller.setDraftFlushHandler(() => _flushPendingDraftSync(persist: false));
    widget.controller.addListener(_onControllerUpdated);
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    if (state == AppLifecycleState.paused ||
        state == AppLifecycleState.inactive ||
        state == AppLifecycleState.hidden ||
        state == AppLifecycleState.detached) {
      _flushPendingDraftSync();
    }
  }

  void _flushPendingDraftSync({bool persist = true}) {
    final hadPending = _draftDebounce?.isActive == true;
    _draftDebounce?.cancel();
    if (widget.controller.authGen != _lastAuthGen) return;
    if (!hadPending && _promptCtrl.text == widget.controller.currentDraftText) {
      return;
    }
    final key = _lastDraftKey.isNotEmpty
        ? _lastDraftKey
        : widget.controller.currentDraftContextKey;
    if (!persist) {
      widget.controller.syncDraftInMemory(
        key,
        _promptCtrl.text,
        expectedAuthGen: _lastAuthGen,
      );
      return;
    }
    unawaited(
      widget.controller.saveDraftForKey(
        key,
        _promptCtrl.text,
        expectedAuthGen: _lastAuthGen,
      ),
    );
  }

  @override
  void dispose() {
    _flushPendingDraftSync();
    widget.controller.setDraftFlushHandler(null);
    WidgetsBinding.instance.removeObserver(this);
    widget.controller.removeListener(_onControllerUpdated);
    _scrollCtrl.removeListener(_handleScroll);
    _scrollCtrl.dispose();
    _promptCtrl.dispose();
    _searchCtrl.dispose();
    for (final c in _askInputs.values) {
      c.dispose();
    }
    super.dispose();
  }

  void _handleScroll() {
    if (!_scrollCtrl.hasClients) return;
    final pos = _scrollCtrl.position;
    final atBottom = (pos.maxScrollExtent - pos.pixels) < 56;
    if (atBottom != _followBottom) {
      setState(() => _followBottom = atBottom);
    }
  }

  void _onControllerUpdated() {
    final nextAuthGen = widget.controller.authGen;
    final nextDraftKey = widget.controller.currentDraftContextKey;
    final nextInjectVer = widget.controller.draftInjectVersion;
    if (nextAuthGen != _lastAuthGen) {
      _draftDebounce?.cancel();
      _lastAuthGen = nextAuthGen;
      _lastDraftKey = nextDraftKey;
      _lastDraftInjectVersion = nextInjectVer;
      _syncDraftBoxFromController();
    } else if (nextDraftKey != _lastDraftKey || nextInjectVer != _lastDraftInjectVersion) {
      final hadPending = _draftDebounce?.isActive == true;
      _draftDebounce?.cancel();
      var carriedNewTurnDraft = false;
      if (hadPending && nextDraftKey != _lastDraftKey) {
        final fromNew = _lastDraftKey.endsWith(':__new__');
        final prefix = fromNew
            ? _lastDraftKey.substring(0, _lastDraftKey.length - '__new__'.length)
            : '';
        if (fromNew &&
            nextDraftKey.startsWith(prefix) &&
            widget.controller.currentDraftText.isEmpty &&
            _promptCtrl.text.isNotEmpty) {
          carriedNewTurnDraft = true;
          unawaited(
            widget.controller.saveDraftForKey(
              nextDraftKey,
              _promptCtrl.text,
              expectedAuthGen: nextAuthGen,
            ),
          );
        } else {
          unawaited(
            widget.controller.saveDraftForKey(
              _lastDraftKey,
              _promptCtrl.text,
              expectedAuthGen: nextAuthGen,
            ),
          );
        }
      }
      _lastDraftKey = nextDraftKey;
      _lastDraftInjectVersion = nextInjectVer;
      if (!carriedNewTurnDraft) {
        _syncDraftBoxFromController();
      }
    }
    final activeAskIds = widget.controller.currentApprovals
        .where((a) => a.isAskUser)
        .map((a) => a.id)
        .toSet();
    final staleAskIds = _askInputs.keys.where((k) => !activeAskIds.contains(k)).toList();
    for (final id in staleAskIds) {
      _askInputs.remove(id)?.dispose();
    }
    final msgs = widget.controller.visibleMessages;
    if (msgs.length != _lastMsgCount) {
      _lastMsgCount = msgs.length;
      if (_followBottom) {
        WidgetsBinding.instance.addPostFrameCallback((_) => _scrollToBottom());
      }
    }
  }

  void _scrollToBottom() {
    if (!_scrollCtrl.hasClients) return;
    _scrollCtrl.jumpTo(_scrollCtrl.position.maxScrollExtent);
  }

  void _syncDraftBoxFromController() {
    final saved = widget.controller.currentDraftText;
    if (_promptCtrl.text != saved) {
      _promptCtrl.value = TextEditingValue(
        text: saved,
        selection: TextSelection.collapsed(offset: saved.length),
      );
    }
  }

  Future<void> _sendPrompt() async {
    if (_sending) return;
    final rawText = _promptCtrl.text;
    final text = rawText.trim();
    if (text.isEmpty) return;
    final originKey = widget.controller.currentDraftContextKey;
    final originAuthGen = widget.controller.authGen;
    _draftDebounce?.cancel();
    _sending = true;
    try {
      final accepted = await widget.controller.dispatchPrompt(text);
      if (!mounted) return;
      if (accepted) {
        if (widget.controller.currentDraftContextKey == originKey &&
            _promptCtrl.text.trim() == text) {
          _promptCtrl.clear();
          setState(() => _followBottom = true);
          WidgetsBinding.instance.addPostFrameCallback((_) => _scrollToBottom());
        }
      } else if (widget.controller.currentDraftContextKey == originKey &&
          widget.controller.authGen == originAuthGen &&
          _promptCtrl.text == rawText) {
        await widget.controller.saveDraftForKey(
          originKey,
          rawText,
          expectedAuthGen: originAuthGen,
        );
      }
    } finally {
      _sending = false;
    }
  }

  Future<void> _captureVoiceToPrompt() async {
    final bridge = widget.platformBridge;
    if (bridge == null || _voiceBusy) return;
    setState(() => _voiceBusy = true);
    try {
      final res = await bridge.requestVoiceTranscript(prompt: '请说出要发给 Equaxis PA 的指令');
      if (!mounted) return;
      if (res.ok && res.transcript.isNotEmpty) {
        await widget.controller.injectTextToDraft(
          res.transcript,
          notice: '语音转写已填入输入框',
        );
      } else if (res.error != null && res.error!.isNotEmpty) {
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(content: Text(res.error!), duration: const Duration(seconds: 2)),
        );
      }
    } finally {
      if (mounted) setState(() => _voiceBusy = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final p = EquaxisPalette.of(context);
    return AnimatedBuilder(
      animation: widget.controller,
      builder: (context, _) {
        final c = widget.controller;
        final node = c.currentNode;
        final phase = c.connectionPhase;
        final approvals = c.currentApprovals;
        final msgs = c.visibleMessages;
        final cwdName = _basename(c.currentCwd);

        return Scaffold(
          appBar: AppBar(
            titleSpacing: 4,
            title: MediaQuery.withClampedTextScaling(
              maxScaleFactor: 1.25,
              child: Row(
                children: [
                  const EquaxisMark(size: 20),
                  const SizedBox(width: 6),
                  Flexible(
                    child: Column(
                      mainAxisSize: MainAxisSize.min,
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: [
                        Row(
                          children: [
                            Flexible(
                              child: Text(
                                node?.name ?? 'Equaxis PA',
                                maxLines: 1,
                                overflow: TextOverflow.ellipsis,
                                style: TextStyle(
                                  fontSize: 14,
                                  fontWeight: FontWeight.w600,
                                  color: p.textStrong,
                                ),
                              ),
                            ),
                            const SizedBox(width: 5),
                            _badge(
                              c.transportBadge,
                              p,
                              color: phase == PaConnectionPhase.open ? p.ok : p.warn,
                            ),
                          ],
                        ),
                        Text(
                          '${_phaseShortLabel(phase, syncing: c.isSyncing, revoked: c.isConnectionRevoked)} · ${cwdName.isEmpty ? '默认目录' : cwdName}',
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                          style: TextStyle(fontSize: 10.5, color: p.textMuted),
                        ),
                      ],
                    ),
                  ),
                ],
              ),
            ),
            actions: [
              IconButton(
                key: const Key('chat_open_files_btn'),
                tooltip: '工作区文件',
                visualDensity: VisualDensity.compact,
                icon: const Icon(Icons.folder_outlined, size: 20),
                onPressed: () async {
                  _draftDebounce?.cancel();
                  await c.saveCurrentDraft(_promptCtrl.text);
                  if (!context.mounted) return;
                  await Navigator.of(context).push(
                    MaterialPageRoute(builder: (_) => FilesScreen(controller: c)),
                  );
                },
              ),
              IconButton(
                key: const Key('chat_open_diff_btn'),
                tooltip: '变更审查',
                visualDensity: VisualDensity.compact,
                icon: const Icon(Icons.difference_outlined, size: 20),
                onPressed: () async {
                  _draftDebounce?.cancel();
                  await c.saveCurrentDraft(_promptCtrl.text);
                  if (!context.mounted) return;
                  await Navigator.of(context).push(
                    MaterialPageRoute(builder: (_) => DiffScreen(controller: c)),
                  );
                },
              ),
              IconButton(
                key: const Key('chat_new_session_btn'),
                tooltip: '新对话',
                visualDensity: VisualDensity.compact,
                icon: const Icon(Icons.add, size: 22),
                onPressed: () async {
                  _draftDebounce?.cancel();
                  await c.saveCurrentDraft(_promptCtrl.text);
                  c.startNewSession();
                  if (!mounted) return;
                  _lastDraftKey = c.currentDraftContextKey;
                  _syncDraftBoxFromController();
                },
              ),
            ],
          ),
          drawer: _buildDrawer(context, c, p),
          body: SafeArea(
            top: false,
            child: LayoutBuilder(
              builder: (context, constraints) {
                final bodyH = constraints.maxHeight.isFinite ? constraints.maxHeight : 600.0;
                final maxTopHeight = math.max(0.0, math.min(240.0, bodyH - 188.0));
                final topBanners = <Widget>[
                  if (phase != PaConnectionPhase.open || c.isConnectionRevoked)
                    _buildConnectionBanner(c, p),
                  if (c.noticeText.isNotEmpty)
                    Container(
                      key: const Key('chat_notice_banner'),
                      width: double.infinity,
                      padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 6),
                      color: (c.noticeIsError ? p.danger : p.accent).withValues(alpha: 0.14),
                      child: Text(
                        c.noticeText,
                        style: TextStyle(
                          fontSize: 12,
                          color: c.noticeIsError ? p.danger : p.textStrong,
                        ),
                      ),
                    ),
                  if (c.hasRecoverableUnsent)
                    Container(
                      key: const Key('recoverable_unsent_banner'),
                      width: double.infinity,
                      padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 6),
                      color: p.warn.withValues(alpha: 0.14),
                      child: Wrap(
                        spacing: 6,
                        runSpacing: 4,
                        crossAxisAlignment: WrapCrossAlignment.center,
                        children: [
                          Text(
                            '发现当前设备之前有 ${c.recoverableUnsentCount} 条未发草稿/待发消息',
                            style: TextStyle(fontSize: 12, color: p.textStrong),
                          ),
                          TextButton(
                            key: const Key('recover_unsent_btn'),
                            onPressed: () => unawaited(c.restoreRecoverableUnsent()),
                            child: const Text('恢复'),
                          ),
                          TextButton(
                            key: const Key('discard_unsent_btn'),
                            onPressed: () => unawaited(c.discardRecoverableUnsent()),
                            child: const Text('忽略'),
                          ),
                        ],
                      ),
                    ),
                  if (approvals.isNotEmpty)
                    Container(
                      width: double.infinity,
                      color: p.warn.withValues(alpha: 0.12),
                      padding: const EdgeInsets.all(10),
                      child: Column(
                        mainAxisSize: MainAxisSize.min,
                        children: approvals.map((a) => _buildApprovalCard(c, a, p)).toList(),
                      ),
                    ),
                  if (c.permissionMode == 'plan')
                    Container(
                      width: double.infinity,
                      padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 6),
                      color: p.warn.withValues(alpha: 0.14),
                      child: Wrap(
                        spacing: 8,
                        runSpacing: 4,
                        crossAxisAlignment: WrapCrossAlignment.center,
                        children: [
                          Text(
                            '只读规划模式 · 仅探索与制定方案',
                            style: TextStyle(fontSize: 12, color: p.warn),
                          ),
                          TextButton(
                            onPressed: () => c.setPermissionMode('default'),
                            child: const Text('退出 Plan'),
                          ),
                        ],
                      ),
                    ),
                ];

                final composerWidget = _buildComposer(c, p);
                return Column(
                  children: [
                    if (topBanners.isNotEmpty && maxTopHeight > 0)
                      ConstrainedBox(
                        constraints: BoxConstraints(maxHeight: maxTopHeight),
                        child: SingleChildScrollView(
                          child: Column(
                            mainAxisSize: MainAxisSize.min,
                            children: topBanners,
                          ),
                        ),
                      ),
                    Expanded(
                      child: Stack(
                        children: [
                          msgs.isEmpty
                              ? _buildWelcome(c, p)
                              : ListView.builder(
                                  controller: _scrollCtrl,
                                  padding: const EdgeInsets.fromLTRB(12, 12, 12, 20),
                                  itemCount: msgs.length,
                                  itemBuilder: (context, index) => _buildMessageRow(c, msgs[index], p),
                                ),
                          if (!_followBottom && msgs.isNotEmpty)
                            Positioned(
                              right: 14,
                              bottom: 10,
                              child: FloatingActionButton.small(
                                backgroundColor: p.elevated,
                                foregroundColor: p.textStrong,
                                onPressed: () {
                                  setState(() => _followBottom = true);
                                  _scrollToBottom();
                                },
                                child: const Icon(Icons.arrow_downward, size: 18),
                              ),
                            ),
                        ],
                      ),
                    ),
                    if (bodyH < 200)
                      ConstrainedBox(
                        constraints: BoxConstraints(maxHeight: bodyH * 0.72),
                        child: SingleChildScrollView(child: composerWidget),
                      )
                    else
                      composerWidget,
                  ],
                );
              },
            ),
          ),
        );
      },
    );
  }

  Widget _buildWelcome(PaController c, EquaxisPalette p) {
    final node = c.currentNode;
    final cwdName = _basename(c.currentCwd);
    final wp = node?.warmPool;
    final statusLine = node == null
        ? '等待连接电脑设备…'
        : !node.online
            ? '节点离线 · 新指令将加入离线队列'
            : (wp?.ready == true ? '节点在线 · ⚡ 热池就绪' : '节点在线 · 随时派单');
    final starters = [
      ('查变更', '请检查当前项目 git status 与最近改动，给出简洁风险摘要。'),
      ('跑测试', '请运行本项目的测试与检查命令并精简汇报结果。'),
      ('修报错', '请排查最近报错原因，在最小范围内修复并验证通过。'),
    ];
    return Center(
      child: SingleChildScrollView(
        padding: const EdgeInsets.all(20),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            const EquaxisMark(size: 48),
            const SizedBox(height: 12),
            Text(
              node != null ? '${node.name} · ${cwdName.isEmpty ? 'Equaxis' : cwdName}' : 'Equaxis 移动工作台',
              textAlign: TextAlign.center,
              style: TextStyle(fontSize: 18, fontWeight: FontWeight.w600, color: p.textStrong),
            ),
            const SizedBox(height: 6),
            Text(statusLine, style: TextStyle(fontSize: 12.5, color: p.textMuted)),
            const SizedBox(height: 16),
            Wrap(
              spacing: 8,
              runSpacing: 8,
              alignment: WrapAlignment.center,
              children: starters
                  .map(
                    (s) => ActionChip(
                      label: Text(s.$1),
                      onPressed: () {
                        _promptCtrl.text = s.$2;
                        unawaited(c.saveCurrentDraft(s.$2));
                      },
                    ),
                  )
                  .toList(),
            ),
          ],
        ),
      ),
    );
  }

  Widget _buildMessageRow(PaController c, PaChatMessage m, EquaxisPalette p) {
    if (m.role == 'user') {
      final ob = m.cmdId.isNotEmpty ? c.findOutbox(m.cmdId) : null;
      return Align(
        alignment: Alignment.centerRight,
        child: Container(
          constraints: BoxConstraints(maxWidth: MediaQuery.of(context).size.width * 0.84),
          margin: const EdgeInsets.symmetric(vertical: 5),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.end,
            children: [
              Container(
                padding: const EdgeInsets.symmetric(horizontal: 13, vertical: 9),
                decoration: BoxDecoration(
                  color: p.surface,
                  borderRadius: BorderRadius.circular(kEquaxisCardRadius),
                  border: Border.all(color: p.borderSubtle),
                ),
                child: SelectableText(
                  m.text,
                  style: TextStyle(fontSize: 14.5, height: 1.55, color: p.textPrimary),
                ),
              ),
              if (ob != null)
                Padding(
                  padding: const EdgeInsets.only(top: 3),
                  child: Row(
                    mainAxisSize: MainAxisSize.min,
                    children: [
                      Text(
                        stageDisplayLabel(ob.stage),
                        style: TextStyle(
                          fontSize: 11,
                          color: ob.stage == 'failed'
                              ? p.danger
                              : (ob.stage == 'unknown' ? p.warn : p.textMuted),
                        ),
                      ),
                      const SizedBox(width: 6),
                      GestureDetector(
                        onTap: () => c.checkDispatchStatus(ob.cmdId),
                        child: Text(
                          '核对',
                          style: TextStyle(fontSize: 11, color: p.accent, fontWeight: FontWeight.w600),
                        ),
                      ),
                    ],
                  ),
                ),
            ],
          ),
        ),
      );
    }

    if (m.role == 'system') {
      return Container(
        margin: const EdgeInsets.symmetric(vertical: 5),
        padding: const EdgeInsets.all(10),
        decoration: BoxDecoration(
          color: (m.isError ? p.danger : p.warn).withValues(alpha: 0.12),
          borderRadius: BorderRadius.circular(kEquaxisCtrlRadius),
          border: Border(
            left: BorderSide(color: m.isError ? p.danger : p.warn, width: 3),
          ),
        ),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Text(
              m.text,
              style: TextStyle(fontSize: 12.5, color: m.isError ? p.danger : p.textPrimary),
            ),
            if (m.retryCmdId.isNotEmpty) ...[
              const SizedBox(height: 6),
              Wrap(
                spacing: 6,
                runSpacing: 4,
                crossAxisAlignment: WrapCrossAlignment.center,
                children: [
                  TextButton(
                    onPressed: () => c.checkDispatchStatus(m.retryCmdId),
                    child: const Text('核对'),
                  ),
                  FilledButton.tonal(
                    onPressed: () => c.retryOutboxCommand(m.retryCmdId),
                    child: const Text('重试'),
                  ),
                  IconButton(
                    tooltip: '删除待办',
                    visualDensity: VisualDensity.compact,
                    icon: Icon(Icons.delete_outline, size: 18, color: p.textMuted),
                    onPressed: () => c.dropOfflineItem(m.retryCmdId),
                  ),
                ],
              ),
            ],
          ],
        ),
      );
    }

    final thinkExpanded = _expandedThink.contains(m.id);
    return Padding(
      padding: const EdgeInsets.symmetric(vertical: 6),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Wrap(
            spacing: 6,
            runSpacing: 4,
            crossAxisAlignment: WrapCrossAlignment.center,
            children: [
              const EquaxisMark(size: 16),
              Text('Equaxis', style: TextStyle(fontSize: 12.5, fontWeight: FontWeight.w600, color: p.textStrong)),
              if (m.modelLabel.isNotEmpty) _badge(m.modelLabel, p),
              if (m.aborted) _badge('已中止', p, color: p.warn),
            ],
          ),
          if (m.thinking.trim().isNotEmpty) ...[
            const SizedBox(height: 6),
            InkWell(
              onTap: () => setState(() {
                if (thinkExpanded) {
                  _expandedThink.remove(m.id);
                } else {
                  _expandedThink.add(m.id);
                }
              }),
              child: Padding(
                padding: const EdgeInsets.symmetric(vertical: 4),
                child: Text(
                  '思考过程 (${m.thinking.length} 字) ${thinkExpanded ? '⌄' : '›'}',
                  style: TextStyle(fontSize: 12, color: p.textMuted),
                ),
              ),
            ),
            if (thinkExpanded)
              Container(
                margin: const EdgeInsets.only(left: 8, bottom: 6),
                padding: const EdgeInsets.only(left: 10),
                decoration: BoxDecoration(
                  border: Border(left: BorderSide(color: p.borderStrong, width: 2)),
                ),
                child: Text(m.thinking, style: TextStyle(fontSize: 12, color: p.textSecondary)),
              ),
          ],
          for (final t in m.tools) _buildToolCard(t, p),
          if (m.text.trim().isNotEmpty) ...[
            const SizedBox(height: 6),
            SelectableText(
              m.text,
              style: TextStyle(fontSize: 14.5, height: 1.62, color: p.textProse),
            ),
          ] else if (m.streaming && m.tools.isEmpty && m.thinking.isEmpty) ...[
            const SizedBox(height: 6),
            Text('正在生成响应…', style: TextStyle(fontSize: 12.5, color: p.textMuted)),
          ],
          ..._buildHandoffActions(m, p),
        ],
      ),
    );
  }

  List<Widget> _buildHandoffActions(PaChatMessage m, EquaxisPalette p) {
    final bridge = widget.platformBridge;
    if (bridge == null) return const [];
    final combined = [m.text, ...m.tools.map((t) => t.output)].join('\n');
    final links = extractAppHandoffLinks(combined);
    if (links.isEmpty) return const [];
    return [
      const SizedBox(height: 8),
      Wrap(
        spacing: 8,
        runSpacing: 6,
        children: [
          for (final link in links)
            OutlinedButton.icon(
              key: Key('pa_chat_handoff_${link.scheme}'),
              style: OutlinedButton.styleFrom(
                visualDensity: VisualDensity.compact,
                side: BorderSide(color: p.accent.withValues(alpha: 0.45)),
              ),
              onPressed: () => unawaited(_triggerAppHandoff(bridge, link)),
              icon: Icon(Icons.open_in_new, size: 14, color: p.accent),
              label: Text(link.label, style: TextStyle(fontSize: 12, color: p.accent)),
            ),
        ],
      ),
    ];
  }

  Future<void> _triggerAppHandoff(PaPlatformBridge bridge, PaAppHandoffLink link) async {
    final res = await bridge.launchAppHandoff(deepLink: link.deepLink, webUrl: link.webUrl);
    if (!mounted) return;
    final msg = res.ok
        ? (res.launched == 'web' ? '未检测到原生 App，已回退打开网页版：${link.label}' : '已唤起 ${link.label}')
        : '无法打开 ${link.label}：${res.error ?? '未安装或协议受限'}';
    ScaffoldMessenger.of(context).showSnackBar(
      SnackBar(content: Text(msg), duration: const Duration(seconds: 2)),
    );
  }

  Widget _buildToolCard(PaToolExecution t, EquaxisPalette p) {
    final open = _expandedTools.contains(t.id);
    final statusColor = t.status == 'error'
        ? p.danger
        : t.status == 'running'
            ? p.accent
            : p.ok;
    return Container(
      margin: const EdgeInsets.only(top: 6),
      decoration: BoxDecoration(
        color: p.surface,
        borderRadius: BorderRadius.circular(kEquaxisCardRadius),
        border: Border.all(color: p.borderSubtle),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          InkWell(
            borderRadius: BorderRadius.circular(kEquaxisCardRadius),
            onTap: () => setState(() {
              if (open) {
                _expandedTools.remove(t.id);
              } else {
                _expandedTools.add(t.id);
              }
            }),
            child: Padding(
              padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 7),
              child: Row(
                children: [
                  Expanded(
                    child: Text(
                      '${t.name} ${t.argsSummary}'.trim(),
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: TextStyle(fontSize: 12, fontFamily: 'monospace', color: p.textStrong),
                    ),
                  ),
                  _badge(t.status, p, color: statusColor),
                ],
              ),
            ),
          ),
          if (open && t.output.isNotEmpty)
            Container(
              padding: const EdgeInsets.all(8),
              decoration: BoxDecoration(
                color: p.input,
                border: Border(top: BorderSide(color: p.borderSubtle)),
              ),
              child: SelectableText(
                t.output,
                style: TextStyle(fontSize: 11.5, fontFamily: 'monospace', color: p.textSecondary),
              ),
            ),
        ],
      ),
    );
  }

  Widget _buildApprovalCard(PaController c, PaApprovalItem a, EquaxisPalette p) {
    final nodeId = a.nodeId.isNotEmpty ? a.nodeId : (c.currentNode?.nodeId ?? c.activeNodeId);
    final busy = c.isApprovalBusy(a.id, nodeId: nodeId);
    final canSubmit = !busy && c.connectionPhase == PaConnectionPhase.open;
    final nodeLabel = c.nodeNameFor(nodeId);
    final projLabel = _basename(a.cwd);
    final targetMeta = projLabel.isNotEmpty
        ? (nodeLabel.isNotEmpty ? '$nodeLabel · $projLabel' : projLabel)
        : nodeLabel;
    if (a.isAskUser) {
      final askCtrl = _askInputs.putIfAbsent(a.id, () => TextEditingController());
      return Container(
        margin: const EdgeInsets.only(bottom: 8),
        padding: const EdgeInsets.all(10),
        decoration: BoxDecoration(
          color: p.surface,
          borderRadius: BorderRadius.circular(kEquaxisCardRadius),
          border: Border.all(color: p.accent),
        ),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            if (targetMeta.isNotEmpty) ...[
              _badge(targetMeta, p, color: p.accent),
              const SizedBox(height: 6),
            ],
            Row(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Expanded(
                  child: Text(
                    a.reason.isNotEmpty ? a.reason : (a.summary.isNotEmpty ? a.summary : '请确认下一步操作'),
                    style: TextStyle(fontWeight: FontWeight.w600, color: p.textStrong),
                  ),
                ),
                const SizedBox(width: 6),
                TextButton(
                  style: TextButton.styleFrom(
                    visualDensity: VisualDensity.compact,
                    padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 4),
                    minimumSize: Size.zero,
                  ),
                  onPressed: !canSubmit
                      ? null
                      : () => c.resolveApproval(
                            nodeId: nodeId,
                            sessionId: a.sessionId,
                            approvalId: a.id,
                            decision: 'deny',
                          ),
                  child: const Text('跳过'),
                ),
              ],
            ),
            if (a.options.isNotEmpty) ...[
              const SizedBox(height: 6),
              Wrap(
                spacing: 6,
                runSpacing: 6,
                children: a.options
                    .map(
                      (opt) => ActionChip(
                        label: Text(opt),
                        onPressed: !canSubmit
                            ? null
                            : () => c.resolveApproval(
                                  nodeId: nodeId,
                                  sessionId: a.sessionId,
                                  approvalId: a.id,
                                  decision: 'approve',
                                  responseValue: opt,
                                ),
                      ),
                    )
                    .toList(),
              ),
            ] else ...[
              const SizedBox(height: 6),
              Row(
                children: [
                  Expanded(
                    child: TextField(
                      controller: askCtrl,
                      decoration: InputDecoration(
                        hintText: a.placeholder.isNotEmpty ? a.placeholder : '输入回复…',
                      ),
                    ),
                  ),
                  const SizedBox(width: 6),
                  ValueListenableBuilder<TextEditingValue>(
                    valueListenable: askCtrl,
                    builder: (_, val, _) {
                      final trimmed = val.text.trim();
                      return FilledButton(
                        onPressed: !canSubmit || trimmed.isEmpty
                            ? null
                            : () => c.resolveApproval(
                                  nodeId: nodeId,
                                  sessionId: a.sessionId,
                                  approvalId: a.id,
                                  decision: 'approve',
                                  responseValue: trimmed,
                                ),
                        child: Text(busy ? '确认中…' : '提交'),
                      );
                    },
                  ),
                ],
              ),
            ],
          ],
        ),
      );
    }

    final riskLower = a.risk.toLowerCase();
    final isBlocked = riskLower == 'blocked';
    final riskColor = (riskLower == 'high' || isBlocked) ? p.danger : p.warn;
    return Container(
      margin: const EdgeInsets.only(bottom: 8),
      padding: const EdgeInsets.all(10),
      decoration: BoxDecoration(
        color: p.surface,
        borderRadius: BorderRadius.circular(kEquaxisCardRadius),
        border: Border.all(color: isBlocked ? p.danger : p.borderStrong),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Wrap(
            spacing: 6,
            runSpacing: 4,
            children: [
              if (targetMeta.isNotEmpty) _badge(targetMeta, p, color: p.accent),
              _badge('审批 · ${a.toolName}', p, color: isBlocked ? p.danger : p.warn),
              _badge(a.risk.toUpperCase(), p, color: riskColor),
            ],
          ),
          if (a.summary.isNotEmpty) ...[
            const SizedBox(height: 6),
            Text(a.summary, style: const TextStyle(fontFamily: 'monospace', fontSize: 12)),
          ],
          const SizedBox(height: 8),
          Wrap(
            spacing: 8,
            runSpacing: 6,
            children: [
              FilledButton.tonal(
                style: isBlocked
                    ? FilledButton.styleFrom(
                        disabledBackgroundColor: p.danger.withValues(alpha: 0.14),
                        disabledForegroundColor: p.danger,
                      )
                    : null,
                onPressed: (!canSubmit || isBlocked)
                    ? null
                    : () => c.resolveApproval(
                          nodeId: nodeId,
                          sessionId: a.sessionId,
                          approvalId: a.id,
                          decision: 'approve',
                        ),
                child: Text(busy ? '确认中…' : '允许一次'),
              ),
              OutlinedButton(
                onPressed: !canSubmit
                    ? null
                    : () => c.resolveApproval(
                          nodeId: nodeId,
                          sessionId: a.sessionId,
                          approvalId: a.id,
                          decision: 'deny',
                        ),
                child: const Text('拒绝'),
              ),
            ],
          ),
        ],
      ),
    );
  }

  Widget _buildComposer(PaController c, EquaxisPalette p) {
    final running = c.isActiveSessionRunning;
    final seenModelKeys = <String>{};
    final models = c.currentModels.where((m) => seenModelKeys.add(m.key)).toList();
    final wp = c.currentNode?.warmPool;
    final warmText = c.currentNode?.online != true
        ? '离线队列'
        : wp?.ready == true
            ? '⚡ 热池就绪'
            : wp?.warming == true
                ? '⚡ 预热中'
                : '⚡ 预热';

    return Container(
      padding: const EdgeInsets.fromLTRB(10, 8, 10, 10),
      decoration: BoxDecoration(
        color: p.chrome,
        border: Border(top: BorderSide(color: p.borderSubtle)),
      ),
      child: Column(
        mainAxisSize: MainAxisSize.min,
        children: [
          Row(
            crossAxisAlignment: CrossAxisAlignment.end,
            children: [
              Expanded(
                child: TextField(
                  key: const Key('chat_prompt_input'),
                  controller: _promptCtrl,
                  minLines: 1,
                  maxLines: 5,
                  onChanged: (v) {
                    _draftDebounce?.cancel();
                    final key = c.currentDraftContextKey;
                    final ag = c.authGen;
                    _draftDebounce = Timer(const Duration(milliseconds: 220), () {
                      unawaited(c.saveDraftForKey(key, v, expectedAuthGen: ag));
                    });
                  },
                  decoration: InputDecoration(
                    hintText: running ? '输入纠偏指令（Steer）…' : '向当前节点派发任务…',
                  ),
                ),
              ),
              const SizedBox(width: 6),
              if (running) ...[
                IconButton(
                  tooltip: '中止任务',
                  style: IconButton.styleFrom(backgroundColor: p.danger.withValues(alpha: 0.16)),
                  onPressed: c.abortActiveSession,
                  icon: Icon(Icons.stop, color: p.danger, size: 18),
                ),
                const SizedBox(width: 4),
              ],
              FilledButton(
                key: const Key('chat_send_btn'),
                onPressed: _sendPrompt,
                style: FilledButton.styleFrom(
                  backgroundColor: p.accent,
                  foregroundColor: p.accentInk,
                  shape: RoundedRectangleBorder(
                    borderRadius: BorderRadius.circular(kEquaxisCtrlRadius),
                  ),
                ),
                child: Text(running ? '纠偏' : '发送'),
              ),
            ],
          ),
          const SizedBox(height: 6),
          SingleChildScrollView(
            scrollDirection: Axis.horizontal,
            child: Row(
              children: [
                DropdownButton<String>(
                  key: const Key('chat_permission_mode_dropdown'),
                  value: kValidPermissionModes.contains(c.permissionMode)
                      ? c.permissionMode
                      : 'default',
                  isDense: true,
                  underline: const SizedBox.shrink(),
                  items: const [
                    DropdownMenuItem(value: 'default', child: Text('默认审批', style: TextStyle(fontSize: 12))),
                    DropdownMenuItem(value: 'acceptEdits', child: Text('自动编辑', style: TextStyle(fontSize: 12))),
                    DropdownMenuItem(value: 'plan', child: Text('只读规划', style: TextStyle(fontSize: 12))),
                    DropdownMenuItem(value: 'auto', child: Text('受控自治', style: TextStyle(fontSize: 12))),
                    DropdownMenuItem(value: 'dontAsk', child: Text('静默拒批', style: TextStyle(fontSize: 12))),
                    DropdownMenuItem(value: 'bypass', child: Text('沙箱直通', style: TextStyle(fontSize: 12))),
                    DropdownMenuItem(value: 'zen', child: Text('Zen 放行', style: TextStyle(fontSize: 12))),
                  ],
                  onChanged: (val) {
                    if (val != null) c.setPermissionMode(val);
                  },
                ),
                const SizedBox(width: 10),
                if (models.isNotEmpty)
                  DropdownButton<String>(
                    value: models.any((m) => m.key == c.selectedModelKey) ? c.selectedModelKey : null,
                    hint: const Text('默认模型', style: TextStyle(fontSize: 12)),
                    isDense: true,
                    underline: const SizedBox.shrink(),
                    items: models
                        .map(
                          (m) => DropdownMenuItem(
                            value: m.key,
                            child: Text('${m.name} · ${m.provider}', style: const TextStyle(fontSize: 12)),
                          ),
                        )
                        .toList(),
                    onChanged: (val) {
                      if (val != null) c.setSelectedModel(val);
                    },
                  ),
                const SizedBox(width: 8),
                ActionChip(
                  label: Text(warmText, style: const TextStyle(fontSize: 11.5)),
                  onPressed: c.triggerPrewarm,
                ),
                if (widget.platformBridge != null) ...[
                  const SizedBox(width: 8),
                  ActionChip(
                    key: const Key('chat_voice_btn'),
                    avatar: Icon(
                      _voiceBusy ? Icons.graphic_eq : Icons.mic_none,
                      size: 15,
                    ),
                    label: Text(
                      _voiceBusy ? '识别中…' : '语音',
                      style: const TextStyle(fontSize: 11.5),
                    ),
                    onPressed: _voiceBusy ? null : _captureVoiceToPrompt,
                  ),
                ],
              ],
            ),
          ),
        ],
      ),
    );
  }

  Widget _buildConnectionBanner(PaController c, EquaxisPalette p) {
    final st = c.transportStatus;
    if (st.revoked) {
      return Container(
        key: const Key('chat_connection_banner'),
        width: double.infinity,
        padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 6),
        color: p.danger.withValues(alpha: 0.14),
        child: Row(
          children: [
            Icon(Icons.gpp_bad_outlined, size: 16, color: p.danger),
            const SizedBox(width: 8),
            Expanded(
              child: Text(
                st.error?.isNotEmpty == true ? st.error! : '设备授权已失效，请重新配对',
                style: TextStyle(fontSize: 12, color: p.danger),
              ),
            ),
            TextButton(
              key: const Key('chat_repair_btn'),
              onPressed: () => unawaited(c.logout()),
              child: Text('重新配对', style: TextStyle(fontSize: 12, color: p.danger)),
            ),
          ],
        ),
      );
    }

    final attempts = st.reconnectAttempts;
    final String label;
    switch (st.phase) {
      case PaConnectionPhase.connecting:
        label = attempts > 0 ? '加密 WSS 重连中（第 $attempts 次）…' : '正在连接加密 WSS 中继…';
      case PaConnectionPhase.closed:
        label = attempts > 0
            ? '加密 WSS 连接已断开（已重连 $attempts 次）'
            : '加密 WSS 连接已断开，等待重连';
      case PaConnectionPhase.idle:
        label = '尚未连接加密 WSS 中继';
      case PaConnectionPhase.open:
        label = '已连接';
    }

    return Container(
      key: const Key('chat_connection_banner'),
      width: double.infinity,
      padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 6),
      color: p.warn.withValues(alpha: 0.14),
      child: Row(
        children: [
          Icon(
            st.phase == PaConnectionPhase.connecting ? Icons.sync : Icons.wifi_off,
            size: 16,
            color: p.warn,
          ),
          const SizedBox(width: 8),
          Expanded(
            child: Text(
              label,
              style: TextStyle(
                fontSize: 12,
                color: p.textStrong,
                fontFeatures: const [FontFeature.tabularFigures()],
              ),
            ),
          ),
          FilledButton.tonal(
            key: const Key('chat_reconnect_now_btn'),
            style: FilledButton.styleFrom(
              visualDensity: VisualDensity.compact,
              padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 4),
              shape: RoundedRectangleBorder(
                borderRadius: BorderRadius.circular(kEquaxisCtrlRadius),
              ),
            ),
            onPressed: () => unawaited(c.reconnectNow()),
            child: const Text('立即重连', style: TextStyle(fontSize: 12)),
          ),
        ],
      ),
    );
  }

  String _phaseShortLabel(
    PaConnectionPhase phase, {
    required bool syncing,
    required bool revoked,
  }) {
    if (revoked) return '已吊销';
    switch (phase) {
      case PaConnectionPhase.open:
        return syncing ? '同步中' : '在线';
      case PaConnectionPhase.connecting:
        return '连接中';
      case PaConnectionPhase.closed:
        return '已断开';
      case PaConnectionPhase.idle:
        return '未连接';
    }
  }

  Widget _badge(String text, EquaxisPalette p, {Color? color}) {
    final c = color ?? p.textSecondary;
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 2),
      decoration: BoxDecoration(
        color: c.withValues(alpha: 0.13),
        borderRadius: BorderRadius.circular(99),
      ),
      child: Text(text, style: TextStyle(fontSize: 10.5, fontWeight: FontWeight.w600, color: c)),
    );
  }

  String _basename(String raw) {
    final cleaned = raw.trim().replaceAll(RegExp(r'[\\/]+$'), '');
    if (cleaned.isEmpty) return '';
    final parts = cleaned.split(RegExp(r'[\\/]')).where((e) => e.isNotEmpty).toList();
    return parts.isEmpty ? cleaned : parts.last;
  }
}
