import 'dart:async';
import 'package:flutter/foundation.dart';
import '../models/pa_protocol.dart';
import '../storage/local_store.dart';
import '../theme/equaxis_theme.dart';
import '../transport/pa_transport.dart';
import '../transport/rtc_channel.dart';

/// 与 desktop/src/main/pa-fleet/pairing.ts 对齐的默认中继地址
const String kDefaultPaRelayUrl = 'https://equaxis-pa-relay.woshilibai678.workers.dev';

class PaThreadState {
  PaThreadState({required this.sessionId});
  final String sessionId;
  String sessionFile = '';
  String cwd = '';
  bool loadingHistory = false;
  bool loadedOnce = false;
  bool hasMore = false;
  int loadedStart = 0;
  bool isRunning = false;
  String modelLabel = '';
  String streamId = '';
  int lastSeq = 0;
  final List<PaChatMessage> messages = [];
}

class PaDraftTurn {
  PaDraftTurn({
    required this.cmdId,
    required this.nodeId,
    required this.cwd,
    required this.userMsg,
    required this.navGen,
    this.stage = 'sending',
    this.error = '',
  });

  final String cmdId;
  final String nodeId;
  final String cwd;
  final PaChatMessage userMsg;
  final int navGen;
  String stage;
  String error;
}

class _PendingCommand {
  _PendingCommand({
    required this.cmdId,
    required this.action,
    required this.nodeId,
    required this.authGen,
    this.sessionId = '',
    this.cwd = '',
    this.userMsg,
    this.navGen,
    this.older = false,
    this.filePath = '',
    this.checkCmdId = '',
    this.timer,
  });

  final String cmdId;
  final String action;
  final String nodeId;
  final int authGen;
  final String sessionId;
  final String cwd;
  final PaChatMessage? userMsg;
  final int? navGen;
  final bool older;
  final String filePath;
  final String checkCmdId;
  bool boundShown = false;
  Timer? timer;
}

String stageDisplayLabel(String stage) {
  switch (stage) {
    case 'received':
      return '电脑已接收';
    case 'preparing_runtime':
      return '正在准备运行时…';
    case 'running':
      return '正在执行…';
    case 'queued':
      return '已加入离线队列';
    case 'bound':
      return '已绑定会话';
    case 'unknown':
      return '状态不明';
    case 'failed':
      return '发送失败';
    default:
      return '正在发送…';
  }
}

/// Mobile 核心状态控制器：本地秒开、配对授权、早绑队列、断线补齐、审批与 Diff
class PaController extends ChangeNotifier {
  PaController({
    required this.store,
    required this.transport,
    PaRtcChannel? rtcChannel,
    this.commandTimeout = const Duration(seconds: 25),
    this.statusPollDelays = const [
      Duration(seconds: 2),
      Duration(seconds: 4),
      Duration(seconds: 8),
      Duration(seconds: 15),
      Duration(seconds: 30),
    ],
  }) : _rtcChannel = rtcChannel ?? PaRtcChannel() {
    _frameSub = transport.frames.listen(_handleFrame);
    _statusSub = transport.statusStream.listen(_handleTransportStatus);
    _rtcChannel.addListener(_onRtcChanged);
    _restoreFromLocal();
  }

  final PaLocalStore store;
  final PaTransportClient transport;
  final PaRtcChannel _rtcChannel;
  final Duration commandTimeout;
  final List<Duration> statusPollDelays;

  late final StreamSubscription<Map<String, dynamic>> _frameSub;
  late final StreamSubscription<PaTransportStatus> _statusSub;

  EquaxisThemeMode _themeMode = EquaxisThemeMode.obsidian;
  String _relayUrl = kDefaultPaRelayUrl;
  String _token = '';
  String _deviceId = '';
  String _activeNodeId = '';
  String _manualOfflineNodeId = '';
  String _permissionMode = 'default';
  String _selectedModelKey = '';
  String _searchQuery = '';
  String _noticeText = '';
  bool _noticeIsError = false;
  String _authError = '';
  String _transportBadge = '中继';
  bool _isSyncing = false;
  int _seqCounter = 0;
  int _navGen = 0;
  int _authGen = 0;
  int _pairGen = 0;
  bool _pairPollInFlight = false;
  bool _archiveCheckedForSession = false;
  Map<String, String> _recoverableDrafts = {};
  List<PaOutboxItem> _recoverableOutbox = [];
  String _recoverableRelayUrl = '';
  Set<String> _recoverableNodeIds = {};

  PaFleetState _fleet = const PaFleetState();
  final Map<String, String> _projByNode = {};
  final Map<String, String> _sessionByNode = {};
  final Map<String, String> _drafts = {};
  final List<PaOutboxItem> _outbox = [];
  final List<PaDraftTurn> _draftTurns = [];
  final Map<String, PaThreadState> _threads = {};
  final Map<String, List<PaStreamEvent>> _preBindBuffer = {};
  final Map<String, List<PaSessionSummary>> _sessionsByNode = {};
  final Map<String, ({List<PaModelDescriptor> models, String defaultKey})> _modelsByNode = {};
  static const _reconcilableStages = <String>{
    'sending',
    'queued',
    'received',
    'preparing_runtime',
    'running',
    'bound',
  };

  final Map<String, _PendingCommand> _pendingCmds = {};
  final Map<String, Timer> _statusPollTimers = {};
  final Map<String, int> _statusPollAttempts = {};
  final Set<String> _manualStatusChecks = {};
  final Set<String> _syncedNodes = {};
  final Set<String> _busyApprovalIds = {};
  final Map<String, int> _resolvedApprovalAt = {};
  final Map<String, Map<String, PaApprovalItem>> _liveApprovals = {};

  PaDiffOverview _diffOverview = const PaDiffOverview(ok: true, cwd: '', branch: '', files: []);
  final Map<String, ({bool loading, String patch, bool truncated, String error})> _diffPatches = {};
  String _selectedDiffPath = '';
  bool _diffLoading = false;

  ({String pairId, String verifyCode, String relayUrl, String statusText})? _pendingPair;
  Timer? _pairPollTimer;
  Timer? _noticeTimer;
  PaPairingTicket? _issuedTicket;
  List<PaAuthorizedDevice> _devices = const [];
  List<PaPendingPairRequest> _pendingPairs = const [];
  bool _loadingDevices = false;
  bool _disposed = false;

  // Getters
  EquaxisThemeMode get themeMode => _themeMode;
  String get relayUrl => _relayUrl;
  String get token => _token;
  String get deviceId => _deviceId;
  bool get isAuthenticated => _token.isNotEmpty;
  PaConnectionPhase get connectionPhase => transport.currentStatus.phase;
  String get transportBadge => _transportBadge;
  bool get rtcEnabled => _rtcChannel.enabled;
  PaRtcChannel get rtcChannel => _rtcChannel;
  bool get isSyncing => _isSyncing;
  String get activeNodeId => _activeNodeId;
  int get authGen => _authGen;
  String get currentDraftContextKey => _draftContextKey();
  String get permissionMode => _permissionMode;
  String get selectedModelKey => _selectedModelKey;
  String get searchQuery => _searchQuery;
  String get noticeText => _noticeText;
  bool get noticeIsError => _noticeIsError;
  String get authError => _authError;
  PaFleetState get fleet => _fleet;
  List<PaOutboxItem> get outbox => List.unmodifiable(_outbox);
  int get maxOutboxItems => PaLocalStore.maxOutboxItems;
  bool get isOutboxFull => _outbox.length >= PaLocalStore.maxOutboxItems;
  ({String pairId, String verifyCode, String relayUrl, String statusText})? get pendingPair =>
      _pendingPair;
  PaPairingTicket? get issuedTicket => _issuedTicket;
  List<PaAuthorizedDevice> get devices => _devices;
  List<PaPendingPairRequest> get pendingPairs => _pendingPairs;
  bool get loadingDevices => _loadingDevices;
  bool get hasRecoverableUnsent =>
      _recoverableDrafts.isNotEmpty || _recoverableOutbox.isNotEmpty;
  int get recoverableUnsentCount =>
      _recoverableDrafts.length + _recoverableOutbox.length;

  PaDiffOverview get diffOverview => _diffOverview;
  bool get diffLoading => _diffLoading;
  String get selectedDiffPath => _selectedDiffPath;
  Map<String, ({bool loading, String patch, bool truncated, String error})> get diffPatches =>
      _diffPatches;

  void setTransportBadge(String badge) {
    if (_transportBadge == badge) return;
    _transportBadge = badge;
    _safeNotify();
  }

  PaNodeInfo? get currentNode {
    if (_fleet.nodes.isEmpty) return null;
    for (final n in _fleet.nodes) {
      if (n.nodeId == _activeNodeId) return n;
    }
    return _fleet.nodes.first;
  }

  String get currentCwd {
    final saved = _projByNode[_activeNodeId] ?? '';
    final node = currentNode;
    if (saved.isNotEmpty) return saved;
    if (node != null && node.projects.isNotEmpty) return node.projects.first.path;
    return '';
  }

  String get activeSessionId => _sessionByNode[_activeNodeId] ?? '';

  PaThreadState? get activeThread {
    if (_activeNodeId.isEmpty || activeSessionId.isEmpty) return null;
    return _threads['$_activeNodeId:$activeSessionId'];
  }

  List<PaDraftTurn> get activeDraftTurns {
    if (activeSessionId.isNotEmpty) return const [];
    final cwdLower = currentCwd.toLowerCase();
    return _draftTurns
        .where(
          (t) =>
              t.nodeId == _activeNodeId &&
              (cwdLower.isEmpty || t.cwd.toLowerCase() == cwdLower),
        )
        .toList();
  }

  List<PaChatMessage> get visibleMessages {
    final th = activeThread;
    if (th != null) return th.messages;
    if (activeSessionId.isEmpty) {
      final list = <PaChatMessage>[];
      for (final dt in activeDraftTurns) {
        list.add(dt.userMsg);
        if (dt.stage == 'unknown') {
          list.add(
            PaChatMessage(
              id: 'unk_${dt.cmdId}',
              role: 'system',
              text: '状态不明：对端未找到该任务记录，请核对后决定是否手动重试',
              isError: false,
              retryCmdId: dt.cmdId,
              timestamp: dt.userMsg.timestamp + 1,
            ),
          );
        } else if (dt.error.isNotEmpty) {
          list.add(
            PaChatMessage(
              id: 'err_${dt.cmdId}',
              role: 'system',
              text: '[派单失败] ${dt.error}',
              isError: true,
              retryCmdId: dt.cmdId,
              timestamp: dt.userMsg.timestamp + 1,
            ),
          );
        } else if (dt.stage != 'sending') {
          list.add(
            PaChatMessage(
              id: 'st_${dt.cmdId}',
              role: 'system',
              text: stageDisplayLabel(dt.stage),
              timestamp: dt.userMsg.timestamp + 1,
            ),
          );
        }
      }
      return list;
    }
    return const [];
  }

  bool get isActiveSessionRunning {
    if (activeThread?.isRunning == true) return true;
    if (activeDraftTurns.any((t) => t.stage != 'failed' && t.stage != 'unknown')) return true;
    final sid = activeSessionId;
    final node = currentNode;
    if (sid.isNotEmpty && node != null) {
      return node.sessions.any((s) => s.sessionId == sid && s.isRunning);
    }
    return false;
  }

  List<PaModelDescriptor> get currentModels =>
      _modelsByNode[_activeNodeId]?.models ?? const [];

  List<PaApprovalItem> approvalsForNode(PaNodeInfo node) {
    if (!node.online) return const [];
    final now = DateTime.now().millisecondsSinceEpoch;
    final byId = <String, PaApprovalItem>{};
    for (final a in node.pendingApprovals) {
      final resolvedAt = _resolvedApprovalAt[a.id];
      if (resolvedAt != null && now - resolvedAt <= 3000) continue;
      byId[a.id] = a;
    }
    final live = _liveApprovals[node.nodeId];
    if (live != null) {
      live.forEach((id, item) {
        byId.putIfAbsent(id, () => item);
      });
    }
    return byId.values.toList();
  }

  List<PaApprovalItem> get currentApprovals {
    final out = <PaApprovalItem>[];
    for (final n in _fleet.nodes) {
      out.addAll(approvalsForNode(n));
    }
    return out;
  }

  bool isApprovalBusy(String approvalId) => _busyApprovalIds.contains(approvalId);

  List<PaSessionSummary> get mergedSessions {
    final node = currentNode;
    if (node == null) return const [];
    final list = <PaSessionSummary>[];
    final byId = <String, int>{};
    final activeCwdLower = currentCwd.toLowerCase();
    bool matchesCwd(String sCwd) =>
        activeCwdLower.isEmpty || sCwd.isEmpty || sCwd.toLowerCase() == activeCwdLower;

    for (final s in _sessionsByNode[node.nodeId] ?? const <PaSessionSummary>[]) {
      if (!matchesCwd(s.cwd)) continue;
      byId[s.sessionId] = list.length;
      list.add(s);
    }
    for (final snap in node.sessions) {
      if (!matchesCwd(snap.cwd)) continue;
      final idx = byId[snap.sessionId];
      if (idx != null) {
        list[idx] = list[idx].copyWith(
          isRunning: snap.isRunning,
          status: snap.status,
          pendingApprovalCount: snap.pendingApprovalCount,
          modelLabel: snap.modelLabel.isNotEmpty ? snap.modelLabel : list[idx].modelLabel,
          permissionMode:
              snap.permissionMode.isNotEmpty ? snap.permissionMode : list[idx].permissionMode,
        );
      } else {
        byId[snap.sessionId] = list.length;
        list.add(
          PaSessionSummary(
            sessionId: snap.sessionId,
            sessionFile: snap.sessionFile,
            cwd: snap.cwd,
            title: snap.sessionId,
            preview: '',
            updatedAt: snap.startedAt,
            isRunning: snap.isRunning,
            status: snap.status,
            pendingApprovalCount: snap.pendingApprovalCount,
            modelLabel: snap.modelLabel,
            permissionMode: snap.permissionMode,
          ),
        );
      }
    }

    final q = _searchQuery.trim().toLowerCase();
    final filtered = q.isEmpty
        ? list
        : list
            .where((s) => '${s.title} ${s.preview} ${s.sessionId} ${s.cwd}'.toLowerCase().contains(q))
            .toList();

    filtered.sort((a, b) {
      if (a.isRunning != b.isRunning) return a.isRunning ? -1 : 1;
      return b.updatedAt.compareTo(a.updatedAt);
    });
    return filtered;
  }

  PaOutboxItem? findOutbox(String cmdId) {
    for (final ob in _outbox) {
      if (ob.cmdId == cmdId) return ob;
    }
    return null;
  }

  String _draftContextKey() {
    final sid = activeSessionId.isEmpty ? '__new__' : activeSessionId;
    return '$_activeNodeId:${currentCwd.toLowerCase()}:$sid';
  }

  String get currentDraftText => _drafts[_draftContextKey()] ?? '';

  Future<bool> _persistOutbox() async {
    try {
      return await store.saveOutbox(_outbox);
    } catch (_) {
      // 存储层异常时返回 false，避免后台同步产生未捕获异步异常
      return false;
    }
  }

  Future<bool> _persistDrafts() async {
    try {
      return await store.saveDrafts(_drafts);
    } catch (_) {
      // 草稿持久化异常时保留内存状态，避免打断输入与派单
      return false;
    }
  }

  Future<void> _preserveDraftIfAbsent(
    String contextKey,
    String text, {
    required int expectedAuthGen,
  }) async {
    if (_disposed || _authGen != expectedAuthGen || contextKey.isEmpty || text.isEmpty) {
      return;
    }
    if ((_drafts[contextKey] ?? '').trim().isNotEmpty) return;
    _drafts[contextKey] = text;
    await _persistDrafts();
  }

  Future<void> saveDraftForKey(
    String contextKey,
    String text, {
    int? expectedAuthGen,
  }) async {
    if (_disposed || contextKey.isEmpty) return;
    if (expectedAuthGen != null && expectedAuthGen != _authGen) return;
    if (text.trim().isEmpty) {
      _drafts.remove(contextKey);
    } else {
      _drafts[contextKey] = text;
    }
    await _persistDrafts();
  }

  Future<void> saveCurrentDraft(String text) => saveDraftForKey(
        _draftContextKey(),
        text,
        expectedAuthGen: _authGen,
      );

  void _onRtcChanged() {
    setTransportBadge(_rtcChannel.badgeLabel);
  }

  Future<void> setRtcEnabled(bool enabled) async {
    _rtcChannel.setEnabled(enabled);
    await store.saveRtcEnabled(enabled);
    _safeNotify();
  }

  void _restoreFromLocal() {
    _themeMode = store.themeMode;
    _rtcChannel.setEnabled(store.rtcEnabled);
    final savedRelay = store.relayUrl;
    if (savedRelay.isNotEmpty) _relayUrl = savedRelay;
    _token = store.token;
    _deviceId = store.getOrCreateDeviceId();
    _activeNodeId = store.lastNodeId;
    _projByNode.addAll(store.projByNode);
    _sessionByNode.addAll(store.sessionByNode);
    _drafts.addAll(store.drafts);
    _outbox.addAll(store.loadOutbox());

    // 恢复最近会话尾部缓存，确保弱网或冷启即时可见
    final tails = store.loadTailCache();
    tails.forEach((key, msgs) {
      final sep = key.indexOf(':');
      if (sep <= 0) return;
      final nId = key.substring(0, sep);
      final sId = key.substring(sep + 1);
      final th = _ensureThread(nId, sId);
      th.messages.addAll(msgs);
    });

    // 恢复未完成的派单气泡与会话关联（断网或进程重启仍显示状态与重试入口）
    for (final ob in _outbox) {
      if (ob.sessionId.isEmpty && ob.prompt.isNotEmpty) {
        _draftTurns.add(
          PaDraftTurn(
            cmdId: ob.cmdId,
            nodeId: ob.nodeId,
            cwd: ob.cwd,
            userMsg: PaChatMessage(
              id: ob.userMsgId.isNotEmpty ? ob.userMsgId : 'u_${ob.cmdId}',
              role: 'user',
              text: ob.prompt,
              cmdId: ob.cmdId,
              timestamp: ob.createdAt,
            ),
            navGen: _navGen,
            stage: ob.stage,
            error: ob.error,
          ),
        );
      } else if (ob.sessionId.isNotEmpty && ob.prompt.isNotEmpty) {
        final th = _ensureThread(ob.nodeId, ob.sessionId);
        if (th.cwd.isEmpty && ob.cwd.isNotEmpty) th.cwd = ob.cwd;
        if (th.sessionFile.isEmpty && ob.sessionFile.isNotEmpty) th.sessionFile = ob.sessionFile;
        if (th.messages.isEmpty) {
          th.messages.add(
            PaChatMessage(
              id: ob.userMsgId.isNotEmpty ? ob.userMsgId : 'u_${ob.cmdId}',
              role: 'user',
              text: ob.prompt,
              cmdId: ob.cmdId,
              timestamp: ob.createdAt,
            ),
          );
          if (ob.stage == 'failed' && ob.error.isNotEmpty) {
            th.messages.add(
              PaChatMessage(
                id: 'err_${ob.cmdId}',
                role: 'system',
                text: '[派单失败] ${ob.error}',
                isError: true,
                retryCmdId: ob.cmdId,
                timestamp: ob.createdAt + 1,
              ),
            );
          } else if (ob.stage == 'unknown') {
            th.messages.add(
              PaChatMessage(
                id: 'unk_${ob.cmdId}',
                role: 'system',
                text: '状态不明：对端未找到该任务记录，请核对后决定是否手动重试',
                isError: false,
                retryCmdId: ob.cmdId,
                timestamp: ob.createdAt + 1,
              ),
            );
          }
        }
      }
    }

    if (_token.isNotEmpty) {
      _isSyncing = true;
      unawaited(connect());
    }
  }

  Future<void> _archiveCurrentUnsent() async {
    if (_relayUrl.isEmpty) return;
    final cleanDrafts = <String, String>{};
    _drafts.forEach((k, v) {
      if (k.isNotEmpty && v.trim().isNotEmpty) {
        cleanDrafts[k] = v;
      }
    });
    final copyOutbox = _outbox
        .map((e) => PaOutboxItem.fromJson(e.toJson()))
        .toList();
    if (cleanDrafts.isEmpty && copyOutbox.isEmpty) return;

    final nodes = <String>{
      ..._fleet.nodes.map((n) => n.nodeId).where((id) => id.isNotEmpty),
      ..._projByNode.keys.where((id) => id.isNotEmpty),
      ..._sessionByNode.keys.where((id) => id.isNotEmpty),
      ...copyOutbox.map((o) => o.nodeId).where((id) => id.isNotEmpty),
    };
    for (final key in cleanDrafts.keys) {
      final sep = key.indexOf(':');
      if (sep > 0) nodes.add(key.substring(0, sep));
    }

    final existing = store.loadUnsentArchive();
    existing.add(
      PaUnsentArchiveEntry(
        relayUrl: _relayUrl,
        tokenFingerprint: tokenFingerprint(_token),
        nodeIds: nodes.toList(),
        drafts: cleanDrafts,
        outbox: copyOutbox,
        savedAt: DateTime.now().millisecondsSinceEpoch,
      ),
    );
    await store.saveUnsentArchive(existing);
  }

  Future<void> _resetAccountState({
    required bool clearPersistedAccount,
    required bool archiveUnsent,
    String authError = '',
  }) {
    final pendingOps = <Future<void>>[];
    if (archiveUnsent) {
      pendingOps.add(_archiveCurrentUnsent());
    }
    _authGen += 1;
    _navGen += 1;
    _pairGen += 1;
    _pairPollTimer?.cancel();
    _pairPollTimer = null;
    _pairPollInFlight = false;
    _noticeTimer?.cancel();
    _noticeTimer = null;
    _cancelAllStatusPolls(resetAttempts: true);
    _manualStatusChecks.clear();
    for (final p in _pendingCmds.values) {
      p.timer?.cancel();
    }
    _pendingCmds.clear();
    _pendingPair = null;
    _token = '';
    _activeNodeId = '';
    _manualOfflineNodeId = '';
    _permissionMode = 'default';
    _selectedModelKey = '';
    _searchQuery = '';
    _noticeText = '';
    _noticeIsError = false;
    _authError = authError;
    _isSyncing = false;
    _fleet = const PaFleetState();
    _projByNode.clear();
    _sessionByNode.clear();
    _drafts.clear();
    _outbox.clear();
    _draftTurns.clear();
    _threads.clear();
    _preBindBuffer.clear();
    _sessionsByNode.clear();
    _modelsByNode.clear();
    _syncedNodes.clear();
    _busyApprovalIds.clear();
    _resolvedApprovalAt.clear();
    _liveApprovals.clear();
    _diffOverview = const PaDiffOverview(ok: true, cwd: '', branch: '', files: []);
    _diffPatches.clear();
    _selectedDiffPath = '';
    _diffLoading = false;
    _issuedTicket = null;
    _devices = const [];
    _pendingPairs = const [];
    _loadingDevices = false;
    _archiveCheckedForSession = false;
    _recoverableDrafts = {};
    _recoverableOutbox = [];
    _recoverableRelayUrl = '';
    _recoverableNodeIds = {};
    _rtcChannel.reset();
    if (clearPersistedAccount) {
      pendingOps.add(store.clearAccountData());
    }
    if (pendingOps.isEmpty) return Future<void>.value();
    return Future.wait(pendingOps);
  }

  Future<void> _restoreSameTokenArchive() async {
    final fp = tokenFingerprint(_token);
    if (_relayUrl.isEmpty || fp.isEmpty) return;
    final archive = store.loadUnsentArchive();
    final remaining = <PaUnsentArchiveEntry>[];
    var changed = false;
    for (final entry in archive) {
      if (entry.relayUrl == _relayUrl && entry.tokenFingerprint == fp) {
        final overflow = _mergeRecoveredItems(
          entry.drafts,
          entry.outbox,
          maxOutboxCap: PaLocalStore.maxOutboxItems,
        );
        if (overflow.isNotEmpty) {
          remaining.add(
            PaUnsentArchiveEntry(
              relayUrl: entry.relayUrl,
              tokenFingerprint: entry.tokenFingerprint,
              nodeIds: entry.nodeIds,
              drafts: const {},
              outbox: overflow,
              savedAt: entry.savedAt,
            ),
          );
        }
        changed = true;
      } else {
        remaining.add(entry);
      }
    }
    if (!changed) return;
    await Future.wait([
      _persistDrafts(),
      _persistOutbox(),
      store.saveUnsentArchive(remaining),
    ]);
  }

  List<PaOutboxItem> _mergeRecoveredItems(
    Map<String, String> draftsToMerge,
    List<PaOutboxItem> outboxToMerge, {
    int? maxOutboxCap,
  }) {
    draftsToMerge.forEach((k, v) {
      if (!_drafts.containsKey(k) && v.trim().isNotEmpty) {
        _drafts[k] = v;
      }
    });
    final existingIds = _outbox.map((e) => e.cmdId).toSet();
    final overflow = <PaOutboxItem>[];
    for (final item in outboxToMerge) {
      if (existingIds.contains(item.cmdId)) continue;
      if (maxOutboxCap != null && _outbox.length >= maxOutboxCap) {
        overflow.add(PaOutboxItem.fromJson(item.toJson()));
        continue;
      }
      final copy = PaOutboxItem.fromJson(item.toJson());
      _outbox.add(copy);
      existingIds.add(copy.cmdId);
      if (copy.sessionId.isEmpty && copy.prompt.isNotEmpty) {
        _draftTurns.add(
          PaDraftTurn(
            cmdId: copy.cmdId,
            nodeId: copy.nodeId,
            cwd: copy.cwd,
            userMsg: PaChatMessage(
              id: copy.userMsgId.isNotEmpty ? copy.userMsgId : 'u_${copy.cmdId}',
              role: 'user',
              text: copy.prompt,
              cmdId: copy.cmdId,
              timestamp: copy.createdAt,
            ),
            navGen: _navGen,
            stage: copy.stage,
            error: copy.error,
          ),
        );
      }
    }
    return overflow;
  }

  void _detectRecoverableArchiveForFleet() {
    if (_archiveCheckedForSession || _relayUrl.isEmpty || _fleet.nodes.isEmpty) return;
    final fleetNodeIds = _fleet.nodes.map((n) => n.nodeId).where((id) => id.isNotEmpty).toSet();
    if (fleetNodeIds.isEmpty) return;
    _archiveCheckedForSession = true;

    final archive = store.loadUnsentArchive();
    final matchedDrafts = <String, String>{};
    final matchedOutbox = <PaOutboxItem>[];
    final seenCmds = _outbox.map((e) => e.cmdId).toSet();

    for (final entry in archive) {
      if (entry.relayUrl != _relayUrl) continue;
      if (!entry.nodeIds.any(fleetNodeIds.contains)) continue;
      entry.drafts.forEach((k, v) {
        final sep = k.indexOf(':');
        final nodePrefix = sep > 0 ? k.substring(0, sep) : '';
        if (nodePrefix.isNotEmpty && fleetNodeIds.contains(nodePrefix) && !_drafts.containsKey(k)) {
          matchedDrafts[k] = v;
        }
      });
      for (final ob in entry.outbox) {
        if (fleetNodeIds.contains(ob.nodeId) && !seenCmds.contains(ob.cmdId)) {
          matchedOutbox.add(PaOutboxItem.fromJson(ob.toJson()));
          seenCmds.add(ob.cmdId);
        }
      }
    }

    if (matchedDrafts.isNotEmpty || matchedOutbox.isNotEmpty) {
      _recoverableDrafts = matchedDrafts;
      _recoverableOutbox = matchedOutbox;
      _recoverableRelayUrl = _relayUrl;
      _recoverableNodeIds = fleetNodeIds;
    }
  }

  Future<void> _consumeRecoverableFromArchive({Set<String> keepOutboxIds = const {}}) async {
    if (_recoverableRelayUrl.isEmpty || _recoverableNodeIds.isEmpty) return;
    final archive = store.loadUnsentArchive();
    final updated = <PaUnsentArchiveEntry>[];
    for (final entry in archive) {
      if (entry.relayUrl != _recoverableRelayUrl ||
          !entry.nodeIds.any(_recoverableNodeIds.contains)) {
        updated.add(entry);
        continue;
      }
      final leftDrafts = Map<String, String>.from(entry.drafts)
        ..removeWhere((k, _) {
          final sep = k.indexOf(':');
          final n = sep > 0 ? k.substring(0, sep) : '';
          return _recoverableNodeIds.contains(n);
        });
      final leftOutbox = entry.outbox
          .where((ob) => !_recoverableNodeIds.contains(ob.nodeId) || keepOutboxIds.contains(ob.cmdId))
          .toList();
      if (leftDrafts.isNotEmpty || leftOutbox.isNotEmpty) {
        final keptNodes = <String>{
          ...entry.nodeIds.where((n) => !_recoverableNodeIds.contains(n)),
          ...leftOutbox.map((o) => o.nodeId).where((n) => n.isNotEmpty),
        };
        updated.add(
          PaUnsentArchiveEntry(
            relayUrl: entry.relayUrl,
            tokenFingerprint: entry.tokenFingerprint,
            nodeIds: keptNodes.toList(),
            drafts: leftDrafts,
            outbox: leftOutbox,
            savedAt: entry.savedAt,
          ),
        );
      }
    }
    if (keepOutboxIds.isEmpty) {
      _recoverableDrafts = {};
      _recoverableOutbox = [];
      _recoverableRelayUrl = '';
      _recoverableNodeIds = {};
    }
    await store.saveUnsentArchive(updated);
  }

  Future<void> restoreRecoverableUnsent() async {
    if (!hasRecoverableUnsent || _disposed) return;
    final myAuthGen = _authGen;
    final beforeOutboxLen = _outbox.length;
    final beforeDraftKeys = _drafts.keys.toSet();
    final overflow = _mergeRecoveredItems(
      _recoverableDrafts,
      _recoverableOutbox,
      maxOutboxCap: PaLocalStore.maxOutboxItems,
    );
    final draftsOk = await _persistDrafts();
    final outboxOk = await _persistOutbox();
    if (_disposed || _authGen != myAuthGen) return;
    if (!draftsOk || !outboxOk) {
      if (_outbox.length > beforeOutboxLen) {
        final addedIds = _outbox.sublist(beforeOutboxLen).map((e) => e.cmdId).toSet();
        _outbox.removeRange(beforeOutboxLen, _outbox.length);
        _draftTurns.removeWhere((t) => addedIds.contains(t.cmdId));
      }
      _drafts.removeWhere((k, _) => !beforeDraftKeys.contains(k));
      _showNotice('恢复未发送内容失败，请检查本地存储后重试', isError: true);
      _safeNotify();
      return;
    }
    if (overflow.isEmpty) {
      await _consumeRecoverableFromArchive();
      if (_disposed || _authGen != myAuthGen) return;
      _showNotice('已恢复未发送内容');
    } else {
      await _consumeRecoverableFromArchive(
        keepOutboxIds: overflow.map((e) => e.cmdId).toSet(),
      );
      if (_disposed || _authGen != myAuthGen) return;
      _recoverableDrafts = {};
      _recoverableOutbox = overflow;
      _showNotice(
        '待发队列已达上限（${PaLocalStore.maxOutboxItems} 条），部分未发消息仍保留在待恢复列表',
        isError: true,
      );
    }
    _safeNotify();
  }

  Future<void> discardRecoverableUnsent() async {
    if (!hasRecoverableUnsent || _disposed) return;
    await _consumeRecoverableFromArchive();
    _safeNotify();
  }

  Future<void> connect() async {
    if (_token.isEmpty || _relayUrl.isEmpty) return;
    _isSyncing = true;
    _safeNotify();
    await transport.connect(relayUrl: _relayUrl, token: _token);
  }

  Future<void> connectManual({required String relayUrl, required String token}) async {
    final cleanRelay = relayUrl.trim().isEmpty ? _relayUrl : relayUrl.trim();
    final cleanToken = token.trim();
    if (cleanToken.isEmpty) {
      _authError = '请输入有效的 PA Token';
      _safeNotify();
      return;
    }
    final normalizedRelay = PaLocalStore.normalizeRelayUrl(cleanRelay);
    if (normalizedRelay.isEmpty) {
      _authError = '请输入有效的 Relay 地址 (http/https)';
      _safeNotify();
      return;
    }
    final isSwitch = normalizedRelay != _relayUrl || cleanToken != _token;
    if (isSwitch) {
      await _resetAccountState(
        clearPersistedAccount: true,
        archiveUnsent: _token.isNotEmpty,
      );
    }
    final myAuthGen = _authGen;
    _authError = '';
    _relayUrl = normalizedRelay;
    _token = cleanToken;
    var savedCreds = false;
    try {
      final relayOk = await store.saveRelayUrl(_relayUrl);
      final tokenOk = await store.saveToken(_token);
      savedCreds = relayOk && tokenOk;
    } catch (_) {
      savedCreds = false;
    }
    if (_disposed || _authGen != myAuthGen) return;
    if (!savedCreds) {
      _token = '';
      _authError = '本地凭据保存失败，请检查存储空间或权限后重试';
      _safeNotify();
      return;
    }
    await _restoreSameTokenArchive();
    if (_disposed || _authGen != myAuthGen) return;
    await connect();
  }

  Future<void> claimPairing({
    String? relayOverride,
    String? pairId,
    String? pairCode,
    String? deviceName,
  }) async {
    final targetRelay = DefaultPaTransportClient.normalizeRelayBase(
      (relayOverride != null && relayOverride.trim().isNotEmpty) ? relayOverride : _relayUrl,
    );
    if (targetRelay.isEmpty) {
      _authError = '请先填写 Relay 地址';
      _safeNotify();
      return;
    }
    _pairPollTimer?.cancel();
    _pairPollTimer = null;
    _pairPollInFlight = false;
    _pairGen += 1;
    final myPairGen = _pairGen;
    final myAuthGen = _authGen;
    _authError = '';
    try {
      final res = await transport.claimPair(
        relayUrl: targetRelay,
        deviceId: _deviceId,
        deviceName: (deviceName != null && deviceName.trim().isNotEmpty)
            ? deviceName.trim()
            : 'Android App',
        pairId: pairId,
        pairCode: pairCode,
      );
      if (_disposed || _pairGen != myPairGen || _authGen != myAuthGen) return;
      _relayUrl = targetRelay;
      await store.saveRelayUrl(_relayUrl);
      if (_disposed || _pairGen != myPairGen || _authGen != myAuthGen) return;
      _pendingPair = (
        pairId: res.pairId,
        verifyCode: res.verifyCode,
        relayUrl: targetRelay,
        statusText: '请在已授权电脑确认本次接入…',
      );
      _safeNotify();
      _startPairPoll(targetRelay, res.pairId, myPairGen);
    } catch (err) {
      if (_disposed || _pairGen != myPairGen || _authGen != myAuthGen) return;
      _pendingPair = null;
      _authError = err.toString().replaceFirst('Bad state: ', '');
      _safeNotify();
    }
  }

  void _startPairPoll(String targetRelay, String pairId, int pairGen) {
    _pairPollTimer?.cancel();
    _pairPollTimer = Timer.periodic(const Duration(milliseconds: 1500), (_) async {
      if (_disposed ||
          _pairPollInFlight ||
          _pairGen != pairGen ||
          _pendingPair == null ||
          _pendingPair!.pairId != pairId) {
        if (_disposed || _pairGen != pairGen || _pendingPair == null || _pendingPair!.pairId != pairId) {
          _pairPollTimer?.cancel();
        }
        return;
      }
      _pairPollInFlight = true;
      try {
        final st = await transport.readPairStatus(
          relayUrl: targetRelay,
          pairId: pairId,
          deviceId: _deviceId,
        );
        if (_disposed || _pairGen != pairGen || _pendingPair?.pairId != pairId) return;
        if (st.status == 'approved' && st.deviceToken != null && st.deviceToken!.isNotEmpty) {
          _pairPollTimer?.cancel();
          _pairPollTimer = null;
          final hadToken = _token.isNotEmpty;
          await _resetAccountState(clearPersistedAccount: true, archiveUnsent: hadToken);
          final myAuthGen = _authGen;
          _relayUrl = targetRelay;
          _token = st.deviceToken!;
          _authError = '';
          var savedCreds = false;
          try {
            final relayOk = await store.saveRelayUrl(_relayUrl);
            final tokenOk = await store.saveToken(_token);
            savedCreds = relayOk && tokenOk;
          } catch (_) {
            savedCreds = false;
          }
          if (_disposed || _authGen != myAuthGen) return;
          if (!savedCreds) {
            _token = '';
            _authError = '本地凭据保存失败，请检查存储空间或权限后重试';
            _safeNotify();
            return;
          }
          _showNotice('配对成功，正在连接舰队');
          await connect();
        } else if (st.status == 'rejected' || st.status == 'expired') {
          _pairPollTimer?.cancel();
          _pairPollTimer = null;
          _pendingPair = null;
          _authError = st.status == 'rejected' ? '电脑已拒绝本次配对请求' : '配对码已过期，请重新生成';
          _safeNotify();
        }
      } catch (err) {
        if (_disposed || _pairGen != pairGen || _pendingPair?.pairId != pairId) return;
        if (err.toString().contains('pair_not_found')) {
          _pairPollTimer?.cancel();
          _pairPollTimer = null;
          _pendingPair = null;
          _authError = '配对票据已失效，请重试';
          _safeNotify();
        }
      } finally {
        _pairPollInFlight = false;
      }
    });
  }

  void cancelPendingPair() {
    _pairGen += 1;
    _pairPollTimer?.cancel();
    _pairPollTimer = null;
    _pairPollInFlight = false;
    _pendingPair = null;
    _safeNotify();
  }

  Future<void> logout() async {
    final resetFuture = _resetAccountState(
      clearPersistedAccount: true,
      archiveUnsent: true,
    );
    await Future.wait([transport.disconnect(), resetFuture]);
    _safeNotify();
  }

  Future<void> setThemeMode(EquaxisThemeMode mode) async {
    _themeMode = mode;
    await store.saveThemeMode(mode);
    _safeNotify();
  }

  void setAppForeground(bool visible) {
    transport.setForeground(visible);
    if (visible && isAuthenticated) {
      if (_activeNodeId.isNotEmpty) {
        _syncNode(_activeNodeId, forceResume: true);
      }
      if (transport.currentStatus.phase == PaConnectionPhase.open) {
        _reconcileOutbox();
      }
    }
  }

  Future<void> selectNode(String nodeId) async {
    final myAuthGen = _authGen;
    _navGen += 1;
    final myNavGen = _navGen;
    _activeNodeId = nodeId;
    PaNodeInfo? target;
    for (final n in _fleet.nodes) {
      if (n.nodeId == nodeId) target = n;
    }
    _manualOfflineNodeId = (target != null && !target.online) ? nodeId : '';
    _diffOverview = PaDiffOverview(ok: true, cwd: currentCwd, branch: '', files: const []);
    _diffPatches.clear();
    _selectedDiffPath = '';
    _diffLoading = false;
    _permissionMode = 'default';
    _selectedModelKey = '';
    _safeNotify();
    await store.saveLastNodeId(nodeId);
    if (_disposed || _authGen != myAuthGen || _navGen != myNavGen) return;
    if (target?.online == true) _syncNode(nodeId, forceResume: true);
  }

  Future<void> selectProject(String cwd) async {
    if (_activeNodeId.isEmpty) return;
    final myAuthGen = _authGen;
    _navGen += 1;
    final myNavGen = _navGen;
    final nodeId = _activeNodeId;
    _projByNode[nodeId] = cwd;
    _sessionByNode.remove(nodeId);
    _sessionsByNode.remove(nodeId);
    _diffOverview = PaDiffOverview(ok: true, cwd: cwd, branch: '', files: const []);
    _diffPatches.clear();
    _selectedDiffPath = '';
    _diffLoading = false;
    _permissionMode = 'default';
    _selectedModelKey = '';
    _safeNotify();
    await store.saveProjByNode(_projByNode);
    if (_disposed || _authGen != myAuthGen || _navGen != myNavGen) return;
    await store.saveSessionByNode(_sessionByNode);
    if (_disposed || _authGen != myAuthGen || _navGen != myNavGen) return;
    _sendCommand('prewarm', {'cwd': cwd});
    _syncNode(nodeId);
  }

  void startNewSession() {
    if (_activeNodeId.isEmpty) return;
    _navGen += 1;
    _sessionByNode.remove(_activeNodeId);
    _permissionMode = 'default';
    _selectedModelKey = '';
    unawaited(store.saveSessionByNode(_sessionByNode));
    _safeNotify();
  }

  Future<void> selectSession(PaSessionSummary session) async {
    if (_activeNodeId.isEmpty) return;
    final myAuthGen = _authGen;
    _navGen += 1;
    final myNavGen = _navGen;
    final nodeId = _activeNodeId;
    _sessionByNode[nodeId] = session.sessionId;
    final th = _ensureThread(nodeId, session.sessionId);
    th.sessionFile = session.sessionFile;
    th.cwd = session.cwd;
    th.loadingHistory = true;
    final prevCwd = _projByNode[nodeId] ?? '';
    if (session.cwd.isNotEmpty) {
      _projByNode[nodeId] = session.cwd;
    }
    _safeNotify();
    if (session.cwd.isNotEmpty && session.cwd != prevCwd) {
      await store.saveProjByNode(_projByNode);
      if (_disposed || _authGen != myAuthGen || _navGen != myNavGen) return;
    }
    await store.saveSessionByNode(_sessionByNode);
    if (_disposed || _authGen != myAuthGen || _navGen != myNavGen) return;
    _sendCommand(
      'get_session_history',
      {
        'sessionId': session.sessionId,
        if (session.sessionFile.isNotEmpty) 'sessionFile': session.sessionFile,
        'limit': 40,
      },
      sessionId: session.sessionId,
    );
  }

  void setSearchQuery(String query) {
    _searchQuery = query;
    _safeNotify();
  }

  void setPermissionMode(String nextMode) {
    _permissionMode = nextMode;
    if (activeSessionId.isNotEmpty) {
      _sendCommand('set_mode', {'sessionId': activeSessionId, 'permissionMode': nextMode});
    }
    _safeNotify();
  }

  void setSelectedModel(String modelKey) {
    _selectedModelKey = modelKey;
    if (activeSessionId.isNotEmpty && modelKey.contains('::')) {
      final idx = modelKey.indexOf('::');
      _sendCommand('set_model', {
        'sessionId': activeSessionId,
        'provider': modelKey.substring(0, idx),
        'modelId': modelKey.substring(idx + 2),
      });
    }
    _safeNotify();
  }

  void triggerPrewarm() {
    if (currentCwd.isEmpty) return;
    _sendCommand('prewarm', {'cwd': currentCwd});
  }

  void abortActiveSession() {
    if (activeSessionId.isEmpty) return;
    _sendCommand('abort_session', {'sessionId': activeSessionId});
    _showNotice('已发送中止指令');
  }

  Future<bool> dispatchPrompt(String rawPrompt) async {
    final text = rawPrompt.trim();
    if (text.isEmpty || _activeNodeId.isEmpty) return false;

    final myAuthGen = _authGen;
    final myNavGen = _navGen;
    final originDraftKey = _draftContextKey();
    final submittedTrimmed = text;

    if (_outbox.length >= PaLocalStore.maxOutboxItems) {
      await _preserveDraftIfAbsent(originDraftKey, text, expectedAuthGen: myAuthGen);
      _showNotice(
        '待发队列已达上限（${PaLocalStore.maxOutboxItems} 条），已保留输入内容；请等待任务完成、或点击重试/删除待办后再发送',
        isError: true,
      );
      return false;
    }

    final nodeId = _activeNodeId;
    final cwd = currentCwd;
    final prevSid = activeSessionId;
    final thExisting = prevSid.isNotEmpty ? _threads['$nodeId:$prevSid'] : null;
    final sFile = thExisting?.sessionFile ?? '';
    final streamingBehavior = isActiveSessionRunning ? 'steer' : '';
    final cmdId = _nextCmdId();
    final now = DateTime.now().millisecondsSinceEpoch;
    final uMsg = PaChatMessage(
      id: 'u_$cmdId',
      role: 'user',
      text: text,
      timestamp: now,
      cmdId: cmdId,
    );

    final outboxItem = PaOutboxItem(
      cmdId: cmdId,
      nodeId: nodeId,
      cwd: cwd,
      sessionId: prevSid,
      sessionFile: sFile,
      prompt: text,
      permissionMode: _permissionMode,
      modelKey: _selectedModelKey,
      streamingBehavior: streamingBehavior,
      userMsgId: uMsg.id,
      stage: 'sending',
      createdAt: now,
    );

    _outbox.add(outboxItem);
    var persisted = false;
    var threw = false;
    try {
      persisted = await store.saveOutbox(_outbox);
    } catch (_) {
      persisted = false;
      threw = true;
    }
    if (_disposed || _authGen != myAuthGen) {
      _outbox.removeWhere((x) => x.cmdId == cmdId);
      return false;
    }
    if (!persisted) {
      _outbox.removeWhere((x) => x.cmdId == cmdId);
      await _preserveDraftIfAbsent(originDraftKey, text, expectedAuthGen: myAuthGen);
      _showNotice(
        threw
            ? '待发队列写入异常，已保留输入内容；请检查存储空间或清理待办后重试'
            : '待发记录保存失败，已保留编辑框文字；请重试或清理待发队列',
        isError: true,
      );
      return false;
    }

    if (_drafts[originDraftKey]?.trim() == submittedTrimmed) {
      _drafts.remove(originDraftKey);
      await _persistDrafts();
      if (_disposed || _authGen != myAuthGen) return false;
    }

    if (prevSid.isNotEmpty) {
      _ensureThread(nodeId, prevSid).messages.add(uMsg);
      _persistTailCache();
    } else {
      _draftTurns.add(
        PaDraftTurn(
          cmdId: cmdId,
          nodeId: nodeId,
          cwd: cwd,
          userMsg: uMsg,
          navGen: myNavGen,
        ),
      );
    }
    _safeNotify();

    final sent = _sendRawCommand(
      cmdId: cmdId,
      action: 'dispatch_task',
      nodeId: nodeId,
      payload: outboxItem.toPayload(),
      sessionId: prevSid,
      cwd: cwd,
      userMsg: uMsg,
      navGen: myNavGen,
    );
    if (sent.isEmpty) {
      _onDispatchError(nodeId, cmdId, prevSid, 'WebSocket 未连接，请稍后重试');
    }
    return true;
  }

  void retryOutboxCommand(String cmdId) {
    final ob = findOutbox(cmdId);
    if (ob == null) return;
    _pendingCmds.remove(cmdId)?.timer?.cancel();
    _cancelStatusPoll(cmdId);
    _statusPollAttempts.remove(cmdId);
    _manualStatusChecks.remove(cmdId);
    ob.stage = 'sending';
    ob.error = '';
    unawaited(_persistOutbox());

    PaDraftTurn? matchedDraft;
    for (final dt in _draftTurns) {
      if (dt.cmdId == cmdId) {
        matchedDraft = dt;
        dt.stage = 'sending';
        dt.error = '';
      }
    }
    if (ob.sessionId.isNotEmpty) {
      _ensureThread(ob.nodeId, ob.sessionId)
          .messages
          .removeWhere((m) => m.retryCmdId == cmdId);
    }
    _safeNotify();

    final uMsg = matchedDraft?.userMsg ??
        PaChatMessage(
          id: ob.userMsgId,
          role: 'user',
          text: ob.prompt,
          timestamp: ob.createdAt,
          cmdId: ob.cmdId,
        );
    final sent = _sendRawCommand(
      cmdId: cmdId,
      action: 'dispatch_task',
      nodeId: ob.nodeId,
      payload: ob.toPayload(),
      sessionId: ob.sessionId,
      cwd: ob.cwd,
      userMsg: uMsg,
      navGen: _navGen,
    );
    if (sent.isEmpty) {
      _onDispatchError(ob.nodeId, cmdId, ob.sessionId, 'WebSocket 未连接，请稍后重试');
    }
  }

  void checkDispatchStatus(String cmdId) {
    final ob = findOutbox(cmdId);
    final targetNodeId = (ob != null && ob.nodeId.isNotEmpty) ? ob.nodeId : _activeNodeId;
    if (targetNodeId.isEmpty) return;
    _cancelStatusPoll(cmdId);
    _statusPollAttempts.remove(cmdId);
    _manualStatusChecks.add(cmdId);
    _sendRawCommand(
      cmdId: _nextCmdId(),
      action: 'dispatch_status',
      nodeId: targetNodeId,
      payload: {'cmdId': cmdId},
      sessionId: ob?.sessionId ?? '',
      cwd: ob?.cwd ?? currentCwd,
      navGen: _navGen,
      checkCmdId: cmdId,
    );
  }

  void _cancelStatusPoll(String cmdId) {
    _statusPollTimers.remove(cmdId)?.cancel();
  }

  void _cancelAllStatusPolls({bool resetAttempts = false}) {
    for (final t in _statusPollTimers.values) {
      t.cancel();
    }
    _statusPollTimers.clear();
    if (resetAttempts) {
      _statusPollAttempts.clear();
    }
  }

  bool _isNodeOnlineForReconcile(String nodeId) {
    if (nodeId.isEmpty) return false;
    for (final n in _fleet.nodes) {
      if (n.nodeId == nodeId) return n.online;
    }
    return false;
  }

  bool _hasInFlightStatusCheck(String cmdId) {
    if (_statusPollTimers.containsKey(cmdId)) return true;
    for (final p in _pendingCmds.values) {
      if (p.action == 'dispatch_status' && p.checkCmdId == cmdId) return true;
    }
    return false;
  }

  void _reconcileOutbox({Set<String>? nodeIds}) {
    if (_disposed || !isAuthenticated || transport.currentStatus.phase != PaConnectionPhase.open) {
      return;
    }
    for (final ob in List<PaOutboxItem>.from(_outbox)) {
      if (nodeIds != null && !nodeIds.contains(ob.nodeId)) continue;
      if (!_reconcilableStages.contains(ob.stage)) continue;
      if (!_isNodeOnlineForReconcile(ob.nodeId)) continue;
      if (_hasInFlightStatusCheck(ob.cmdId)) continue;
      _sendRawCommand(
        cmdId: _nextCmdId(),
        action: 'dispatch_status',
        nodeId: ob.nodeId,
        payload: {'cmdId': ob.cmdId},
        sessionId: ob.sessionId,
        cwd: ob.cwd,
        navGen: _navGen,
        checkCmdId: ob.cmdId,
      );
    }
  }

  void _scheduleStatusPoll(String checkId, String targetNodeId) {
    _cancelStatusPoll(checkId);
    if (_disposed || !isAuthenticated || statusPollDelays.isEmpty) return;
    final ob = findOutbox(checkId);
    if (ob == null || !_reconcilableStages.contains(ob.stage)) return;
    final attempt = _statusPollAttempts[checkId] ?? 0;
    if (attempt >= statusPollDelays.length) return;
    final myAuthGen = _authGen;
    _statusPollTimers[checkId] = Timer(statusPollDelays[attempt], () {
      _statusPollTimers.remove(checkId);
      if (_disposed || _authGen != myAuthGen || !isAuthenticated) return;
      if (transport.currentStatus.phase != PaConnectionPhase.open) return;
      final currentOb = findOutbox(checkId);
      if (currentOb == null || !_reconcilableStages.contains(currentOb.stage)) return;
      final nodeId = currentOb.nodeId.isNotEmpty ? currentOb.nodeId : targetNodeId;
      if (!_isNodeOnlineForReconcile(nodeId)) return;
      _statusPollAttempts[checkId] = attempt + 1;
      _sendRawCommand(
        cmdId: _nextCmdId(),
        action: 'dispatch_status',
        nodeId: nodeId,
        payload: {'cmdId': checkId},
        sessionId: currentOb.sessionId,
        cwd: currentOb.cwd,
        navGen: _navGen,
        checkCmdId: checkId,
      );
    });
  }

  ({PaThreadState thread, PaDraftTurn? draft, PaOutboxItem? outbox}) _bindOutboxToSession({
    required String cmdId,
    required String nodeId,
    required String sessionId,
    String turnId = '',
    String sessionFile = '',
    String cwd = '',
    String stage = 'bound',
    bool removeFromOutbox = false,
  }) {
    final ob = findOutbox(cmdId);
    if (ob != null) {
      if (removeFromOutbox) {
        _outbox.removeWhere((x) => x.cmdId == cmdId);
      } else {
        ob.sessionId = sessionId;
        if (turnId.isNotEmpty) ob.turnId = turnId;
        ob.stage = stage;
        ob.error = '';
      }
      unawaited(_persistOutbox());
    }

    PaDraftTurn? dt;
    final dtIdx = _draftTurns.indexWhere((t) => t.cmdId == cmdId);
    if (dtIdx >= 0) {
      dt = _draftTurns.removeAt(dtIdx);
    }

    final th = _ensureThread(nodeId, sessionId);
    th.messages.removeWhere((m) => m.retryCmdId == cmdId);
    if (sessionFile.isNotEmpty) th.sessionFile = sessionFile;
    if (cwd.isNotEmpty) th.cwd = cwd;

    final uMsg = dt?.userMsg ??
        _pendingCmds[cmdId]?.userMsg ??
        (ob != null
            ? PaChatMessage(
                id: ob.userMsgId,
                role: 'user',
                text: ob.prompt,
                timestamp: ob.createdAt,
                cmdId: ob.cmdId,
              )
            : null);
    if (uMsg != null && !th.messages.any((m) => m.id == uMsg.id)) {
      final insertIdx =
          th.messages.indexWhere((m) => m.role == 'assistant' && m.timestamp >= uMsg.timestamp - 2000);
      if (insertIdx >= 0) {
        th.messages.insert(insertIdx, uMsg);
      } else {
        th.messages.add(uMsg);
      }
      _persistTailCache();
    }

    if (turnId.isNotEmpty) {
      final buffered = _preBindBuffer.remove(turnId);
      if (buffered != null) {
        for (final ev in buffered) {
          onNodeEvent(
            nodeId,
            PaStreamEvent.fromJson({...ev.raw, 'sessionId': sessionId}),
          );
        }
      }
    }

    final stayOnDraft = dt != null
        ? (dt.navGen == _navGen && dt.cwd.toLowerCase() == currentCwd.toLowerCase())
        : (activeSessionId.isEmpty &&
            ob != null &&
            ob.nodeId == nodeId &&
            ob.cwd.toLowerCase() == currentCwd.toLowerCase());
    if (stayOnDraft && nodeId == _activeNodeId) {
      _sessionByNode[nodeId] = sessionId;
      unawaited(store.saveSessionByNode(_sessionByNode));
    }

    return (thread: th, draft: dt, outbox: ob);
  }

  void resolveApproval({
    required String nodeId,
    required String sessionId,
    required String approvalId,
    required String decision,
    String? responseValue,
  }) {
    _busyApprovalIds.add(approvalId);
    _safeNotify();
    transport.sendFrame({
      'type': 'approve_action',
      'nodeId': nodeId,
      'sessionId': sessionId,
      'approvalId': approvalId,
      'decision': decision,
      'responseValue': ?responseValue,
    });
  }

  void flushOfflineItem(String id) {
    transport.sendFrame({'type': 'flush_offline_item', 'id': id});
  }

  void dropOfflineItem(String id) {
    transport.sendFrame({'type': 'drop_offline_item', 'id': id});
    _pendingCmds.remove(id)?.timer?.cancel();
    _cancelStatusPoll(id);
    _statusPollAttempts.remove(id);
    _manualStatusChecks.remove(id);
    final ob = findOutbox(id);
    if (ob != null && ob.sessionId.isNotEmpty) {
      _ensureThread(ob.nodeId, ob.sessionId)
          .messages
          .removeWhere((m) => m.retryCmdId == id);
    }
    _outbox.removeWhere((x) => x.cmdId == id);
    _draftTurns.removeWhere((t) => t.cmdId == id);
    _fleet = PaFleetState(
      nodes: _fleet.nodes,
      offlineQueue: _fleet.offlineQueue.where((q) => q.id != id).toList(),
    );
    unawaited(_persistOutbox());
    _safeNotify();
  }

  void loadDiff() {
    if (_activeNodeId.isEmpty) return;
    _diffLoading = true;
    _selectedDiffPath = '';
    _diffPatches.clear();
    _safeNotify();
    _sendCommand('get_diff', {if (currentCwd.isNotEmpty) 'cwd': currentCwd});
  }

  void loadDiffFile(String filePath) {
    _selectedDiffPath = filePath;
    if (_diffPatches.containsKey(filePath)) {
      _safeNotify();
      return;
    }
    _diffPatches[filePath] = (loading: true, patch: '', truncated: false, error: '');
    _safeNotify();
    _sendCommand(
      'get_diff_file',
      {if (currentCwd.isNotEmpty) 'cwd': currentCwd, 'filePath': filePath},
      filePath: filePath,
    );
  }

  Future<void> refreshDevices() async {
    if (_token.isEmpty || _relayUrl.isEmpty) return;
    final myAuthGen = _authGen;
    _loadingDevices = true;
    _safeNotify();
    try {
      final res = await transport.listDevices(relayUrl: _relayUrl, token: _token);
      if (_disposed || _authGen != myAuthGen) return;
      _devices = res.devices;
      _pendingPairs = res.pendingPairs;
    } catch (err) {
      if (_disposed || _authGen != myAuthGen) return;
      _showNotice('刷新设备失败: $err');
    } finally {
      if (!_disposed && _authGen == myAuthGen) {
        _loadingDevices = false;
        _safeNotify();
      }
    }
  }

  Future<void> generatePairCodeForOtherDevice() async {
    if (_token.isEmpty || _relayUrl.isEmpty) return;
    final myAuthGen = _authGen;
    try {
      final ticket = await transport.createPairTicket(
        relayUrl: _relayUrl,
        token: _token,
        deviceId: _deviceId,
      );
      if (_disposed || _authGen != myAuthGen) return;
      _issuedTicket = ticket;
      _showNotice('已生成 6 位配对码: ${_issuedTicket!.pairCode}');
      _safeNotify();
    } catch (err) {
      if (_disposed || _authGen != myAuthGen) return;
      _showNotice('生成配对码失败: $err');
    }
  }

  Future<void> approvePendingPair(String pairId) async {
    final myAuthGen = _authGen;
    try {
      await transport.approvePair(relayUrl: _relayUrl, token: _token, pairId: pairId);
      if (_disposed || _authGen != myAuthGen) return;
      _showNotice('已批准设备接入');
      await refreshDevices();
    } catch (err) {
      if (_disposed || _authGen != myAuthGen) return;
      _showNotice('批准失败: $err');
    }
  }

  Future<void> rejectPendingPair(String pairId) async {
    final myAuthGen = _authGen;
    try {
      await transport.rejectPair(relayUrl: _relayUrl, token: _token, pairId: pairId);
      if (_disposed || _authGen != myAuthGen) return;
      await refreshDevices();
    } catch (err) {
      if (_disposed || _authGen != myAuthGen) return;
      _showNotice('拒绝失败: $err');
    }
  }

  Future<void> revokeAuthorizedDevice(String deviceId) async {
    final myAuthGen = _authGen;
    try {
      await transport.revokeDevice(relayUrl: _relayUrl, token: _token, deviceId: deviceId);
      if (_disposed || _authGen != myAuthGen) return;
      if (deviceId == _deviceId) {
        await logout();
        return;
      }
      _showNotice('已吊销设备授权');
      await refreshDevices();
    } catch (err) {
      if (_disposed || _authGen != myAuthGen) return;
      _showNotice('撤销失败: $err');
    }
  }

  // --- Internal Command & Frame Handling ---

  String _nextCmdId() {
    _seqCounter += 1;
    return 'mc_${DateTime.now().millisecondsSinceEpoch.toRadixString(36)}_$_seqCounter';
  }

  String _sendCommand(
    String action,
    Map<String, dynamic> payload, {
    String sessionId = '',
    bool older = false,
    String filePath = '',
    String checkCmdId = '',
  }) {
    return _sendRawCommand(
      cmdId: _nextCmdId(),
      action: action,
      nodeId: _activeNodeId,
      payload: payload,
      sessionId: sessionId,
      cwd: currentCwd,
      navGen: _navGen,
      older: older,
      filePath: filePath,
      checkCmdId: checkCmdId,
    );
  }

  String _sendRawCommand({
    required String cmdId,
    required String action,
    required String nodeId,
    required Map<String, dynamic> payload,
    String sessionId = '',
    String cwd = '',
    PaChatMessage? userMsg,
    int? navGen,
    bool older = false,
    String filePath = '',
    String checkCmdId = '',
  }) {
    if (nodeId.isEmpty || transport.currentStatus.phase != PaConnectionPhase.open) {
      return '';
    }
    _pendingCmds[cmdId]?.timer?.cancel();
    Timer? tmr;
    if (action == 'dispatch_task' || action == 'send_prompt') {
      tmr = Timer(commandTimeout, () {
        final p = _pendingCmds.remove(cmdId);
        if (p != null && p.authGen == _authGen) {
          _onDispatchError(nodeId, cmdId, p.sessionId, '等待回执超时，可核对或重试');
        }
      });
    }
    _pendingCmds[cmdId] = _PendingCommand(
      cmdId: cmdId,
      action: action,
      nodeId: nodeId,
      authGen: _authGen,
      sessionId: sessionId,
      cwd: cwd,
      userMsg: userMsg,
      navGen: navGen,
      older: older,
      filePath: filePath,
      checkCmdId: checkCmdId,
      timer: tmr,
    );
    final frame = {
      'type': 'client_cmd',
      'cmdId': cmdId,
      'nodeId': nodeId,
      'action': action,
      'payload': payload,
    };
    final sentViaRtc =
        _rtcChannel.shouldUseDirect(action, nodeId) && _rtcChannel.sendDirectCommand(frame);
    final ok = sentViaRtc || transport.sendFrame(frame);
    if (!ok) {
      _pendingCmds.remove(cmdId)?.timer?.cancel();
      return '';
    }
    return cmdId;
  }

  void _handleTransportStatus(PaTransportStatus st) {
    if (st.revoked) {
      unawaited(
        _resetAccountState(
          clearPersistedAccount: true,
          archiveUnsent: true,
          authError: st.error ?? '设备授权已失效，请重新配对',
        ),
      );
      unawaited(transport.disconnect());
    } else if (st.phase == PaConnectionPhase.open) {
      _syncedNodes.clear();
      _cancelAllStatusPolls(resetAttempts: true);
      _pendingCmds.removeWhere((_, p) {
        if (p.action == 'dispatch_status') {
          p.timer?.cancel();
          return true;
        }
        return false;
      });
      if (_activeNodeId.isNotEmpty) {
        final node = currentNode;
        if (node?.online == true) {
          _syncNode(_activeNodeId, forceResume: true);
        }
      }
      _reconcileOutbox();
    }
    _safeNotify();
  }

  void _syncNode(String nodeId, {bool forceResume = false}) {
    if (nodeId.isEmpty || transport.currentStatus.phase != PaConnectionPhase.open) return;
    _syncedNodes.add(nodeId);
    final cwd = nodeId == _activeNodeId ? currentCwd : (_projByNode[nodeId] ?? '');
    _sendRawCommand(
      cmdId: _nextCmdId(),
      action: 'list_sessions',
      nodeId: nodeId,
      cwd: cwd,
      navGen: _navGen,
      payload: {if (cwd.isNotEmpty) 'cwd': cwd, 'limit': 30},
    );
    _sendRawCommand(
      cmdId: _nextCmdId(),
      action: 'get_models',
      nodeId: nodeId,
      cwd: cwd,
      navGen: _navGen,
      payload: {if (cwd.isNotEmpty) 'cwd': cwd},
    );
    if (forceResume && nodeId == _activeNodeId && activeSessionId.isNotEmpty) {
      final th = activeThread;
      if (th != null && th.streamId.isNotEmpty && th.lastSeq > 0) {
        _sendRawCommand(
          cmdId: _nextCmdId(),
          action: 'resume_session',
          nodeId: nodeId,
          sessionId: th.sessionId,
          cwd: th.cwd,
          navGen: _navGen,
          payload: {'sessionId': th.sessionId, 'streamId': th.streamId, 'lastSeq': th.lastSeq},
        );
      }
    }
  }

  void _handleFrame(Map<String, dynamic> frame) {
    if (_disposed || !isAuthenticated) return;
    final type = frame['type']?.toString() ?? '';
    if (type == 'fleet_state') {
      final prevOnline = _fleet.nodes.where((n) => n.online).map((n) => n.nodeId).toSet();
      _isSyncing = false;
      _fleet = PaFleetState.fromJson(frame);
      _pickActiveNode();
      _detectRecoverableArchiveForFleet();
      for (final n in _fleet.nodes) {
        final live = _liveApprovals[n.nodeId];
        if (live != null) {
          final snapIds = n.pendingApprovals.map((a) => a.id).toSet();
          live.removeWhere((id, _) => snapIds.contains(id));
        }
        for (final snap in n.sessions) {
          final th = _threads['${n.nodeId}:${snap.sessionId}'];
          if (th != null) {
            th.isRunning = snap.isRunning;
            if (!th.isRunning) {
              for (final m in th.messages) {
                m.streaming = false;
                for (final t in m.tools) {
                  if (t.status == 'running') t.status = 'done';
                }
              }
            }
          }
        }
      }
      final node = currentNode;
      if (node != null && node.online && !_syncedNodes.contains(node.nodeId)) {
        _syncNode(node.nodeId, forceResume: true);
      }
      final newlyOnline =
          _fleet.nodes.where((n) => n.online && !prevOnline.contains(n.nodeId)).map((n) => n.nodeId).toSet();
      if (newlyOnline.isNotEmpty) {
        _reconcileOutbox(nodeIds: newlyOnline);
      }
      _safeNotify();
      return;
    }

    if (type == 'dispatch_ack') {
      _onDispatchAck(frame);
      return;
    }

    if (type == 'turn_bound') {
      _onTurnBound(frame);
      return;
    }

    if (type == 'pair_pending' && frame['request'] is Map) {
      final req = PaPendingPairRequest.fromJson(
        (frame['request'] as Map).map((k, v) => MapEntry(k.toString(), v)),
      );
      _pendingPairs = [req, ..._pendingPairs.where((p) => p.pairId != req.pairId)];
      _showNotice('收到新设备配对请求 · 核对码 ${req.verifyCode}');
      _safeNotify();
      return;
    }

    if (type == 'node_events') {
      final nodeId = frame['nodeId']?.toString() ?? '';
      final events = frame['events'] is List ? frame['events'] as List : const [];
      for (final item in events) {
        if (item is Map) {
          onNodeEvent(nodeId, PaStreamEvent.fromJson(item.map((k, v) => MapEntry(k.toString(), v))));
        }
      }
      _safeNotify();
      return;
    }

    if (type == 'cmd_result') {
      _onCmdResult(frame);
      return;
    }

    if (type == 'rtc_signal') {
      unawaited(_rtcChannel.handleSignal(frame));
      return;
    }

    if (type == 'rtc_signal_error') {
      _rtcChannel.handleSignalError(frame);
    }
  }

  void _pickActiveNode() {
    if (_fleet.nodes.isEmpty) return;
    PaNodeInfo? current;
    for (final n in _fleet.nodes) {
      if (n.nodeId == _activeNodeId) {
        current = n;
        break;
      }
    }
    if (current == null) {
      final firstOn = _fleet.nodes.where((n) => n.online).toList();
      final chosen = firstOn.isNotEmpty ? firstOn.first : _fleet.nodes.first;
      if (_activeNodeId != chosen.nodeId) {
        _activeNodeId = chosen.nodeId;
        _navGen += 1;
        unawaited(store.saveLastNodeId(_activeNodeId));
      }
      return;
    }
    if (!current.online && current.nodeId != _manualOfflineNodeId) {
      final onlineNodes = _fleet.nodes.where((n) => n.online).toList();
      if (onlineNodes.isNotEmpty) {
        onlineNodes.sort((a, b) => b.runningCount.compareTo(a.runningCount));
        final best = onlineNodes.first;
        _activeNodeId = best.nodeId;
        _navGen += 1;
        unawaited(store.saveLastNodeId(_activeNodeId));
        _showNotice('上次节点已离线，已自动切至在线节点 ${best.name}');
      }
    }
  }

  static const _stageRank = <String, int>{
    'sending': 0,
    'queued': 1,
    'received': 2,
    'preparing_runtime': 3,
    'running': 4,
    'bound': 5,
  };

  bool _shouldAdvanceStage(String prev, String next) {
    final nextR = _stageRank[next];
    final prevR = _stageRank[prev];
    if (nextR == null || prevR == null) return true;
    return nextR >= prevR;
  }

  void _onDispatchAck(Map<String, dynamic> frame) {
    final cmdId = frame['cmdId']?.toString() ?? '';
    final stage = frame['stage']?.toString() ?? 'received';
    final ackNodeId = frame['nodeId']?.toString() ?? '';
    if (cmdId.isEmpty) return;
    _pendingCmds[cmdId]?.timer?.cancel();
    final ob = findOutbox(cmdId);
    if (ob != null && ackNodeId.isNotEmpty && ob.nodeId.isNotEmpty && ob.nodeId != ackNodeId) {
      return;
    }
    if (ob != null && _shouldAdvanceStage(ob.stage, stage)) {
      ob.stage = stage;
      ob.error = '';
      unawaited(_persistOutbox());
    }
    for (final dt in _draftTurns) {
      if (dt.cmdId == cmdId && dt.stage != 'bound' && _shouldAdvanceStage(dt.stage, stage)) {
        dt.stage = stage;
        dt.error = '';
      }
    }
    _safeNotify();
  }

  void _onTurnBound(Map<String, dynamic> frame) {
    final cmdId = frame['cmdId']?.toString() ?? '';
    final sid = frame['sessionId']?.toString() ?? '';
    final nodeId = frame['nodeId']?.toString() ?? _activeNodeId;
    final turnId = frame['turnId']?.toString() ?? '';
    if (sid.isEmpty || nodeId.isEmpty) return;

    _pendingCmds[cmdId]?.timer?.cancel();
    _bindOutboxToSession(
      cmdId: cmdId,
      nodeId: nodeId,
      sessionId: sid,
      turnId: turnId,
      sessionFile: frame['sessionFile']?.toString() ?? '',
      cwd: frame['cwd']?.toString() ?? '',
      stage: 'bound',
    );
    if (cmdId.isNotEmpty && _pendingCmds.containsKey(cmdId)) {
      _pendingCmds[cmdId]!.boundShown = true;
    }
    _safeNotify();
  }

  void _onDispatchError(String nodeId, String cmdId, String prevSid, String error) {
    _cancelStatusPoll(cmdId);
    _statusPollAttempts.remove(cmdId);
    _manualStatusChecks.remove(cmdId);
    final ob = findOutbox(cmdId);
    if (ob != null) {
      ob.stage = 'failed';
      ob.error = error;
      unawaited(_persistOutbox());
    }
    PaDraftTurn? draft;
    for (final dt in _draftTurns) {
      if (dt.cmdId == cmdId) {
        draft = dt;
        dt.stage = 'failed';
        dt.error = error;
      }
    }
    if (draft == null && prevSid.isNotEmpty) {
      final th = _ensureThread(nodeId, prevSid);
      if (!th.messages.any((m) => m.retryCmdId == cmdId)) {
        th.messages.add(
          PaChatMessage(
            id: 'err_$cmdId',
            role: 'system',
            text: '[派单失败] $error',
            isError: true,
            retryCmdId: cmdId,
            timestamp: DateTime.now().millisecondsSinceEpoch,
          ),
        );
      }
    }
    _showNotice('派单失败: $error', isError: true);
    _safeNotify();
  }

  void _onCmdResult(Map<String, dynamic> frame) {
    final cmdId = frame['cmdId']?.toString() ?? '';
    final req = cmdId.isNotEmpty ? _pendingCmds.remove(cmdId) : null;
    req?.timer?.cancel();
    if (req != null && req.authGen != _authGen) return;

    final ok = frame['ok'] == true;
    final action = frame['action']?.toString() ?? req?.action ?? '';
    final nodeId = frame['nodeId']?.toString() ?? req?.nodeId ?? _activeNodeId;
    final data = frame['data'] is Map
        ? (frame['data'] as Map).map((k, v) => MapEntry(k.toString(), v))
        : <String, dynamic>{};

    if (action == 'list_sessions') {
      if (req != null &&
          req.cwd.isNotEmpty &&
          nodeId == _activeNodeId &&
          req.cwd.toLowerCase() != currentCwd.toLowerCase()) {
        return;
      }
      if (ok && data['sessions'] is List) {
        _sessionsByNode[nodeId] = (data['sessions'] as List)
            .whereType<Map>()
            .map((e) => PaSessionSummary.fromJson(e.map((k, v) => MapEntry(k.toString(), v))))
            .toList();
      }
      _safeNotify();
      return;
    }

    if (action == 'get_models') {
      if (req != null &&
          req.cwd.isNotEmpty &&
          nodeId == _activeNodeId &&
          req.cwd.toLowerCase() != currentCwd.toLowerCase()) {
        return;
      }
      if (ok && data['models'] is List) {
        final list = (data['models'] as List)
            .whereType<Map>()
            .map((e) => PaModelDescriptor.fromJson(e.map((k, v) => MapEntry(k.toString(), v))))
            .toList();
        final dp = data['defaultProvider']?.toString() ?? '';
        final dm = data['defaultModel']?.toString() ?? '';
        _modelsByNode[nodeId] = (
          models: list,
          defaultKey: dp.isNotEmpty && dm.isNotEmpty ? '$dp::$dm' : '',
        );
        if (nodeId == _activeNodeId && _selectedModelKey.isEmpty && dp.isNotEmpty && dm.isNotEmpty) {
          _selectedModelKey = '$dp::$dm';
        }
      }
      _safeNotify();
      return;
    }

    if (action == 'resume_session') {
      final sid = data['sessionId']?.toString() ?? req?.sessionId ?? activeSessionId;
      if (sid.isEmpty) return;
      if (!ok || data['snapshotRequired'] == true) {
        final th = _ensureThread(nodeId, sid);
        _sendRawCommand(
          cmdId: _nextCmdId(),
          action: 'get_session_history',
          nodeId: nodeId,
          sessionId: sid,
          payload: {
            'sessionId': sid,
            if (th.sessionFile.isNotEmpty) 'sessionFile': th.sessionFile,
            'limit': 40,
          },
        );
        return;
      }
      final events = data['events'] is List ? data['events'] as List : const [];
      for (final item in events) {
        if (item is Map) {
          onNodeEvent(
            nodeId,
            PaStreamEvent.fromJson({
              ...item.map((k, v) => MapEntry(k.toString(), v)),
              'sessionId': sid,
            }),
          );
        }
      }
      _safeNotify();
      return;
    }

    if (action == 'dispatch_status') {
      if (cmdId.isNotEmpty && req == null) return;
      String firstNonEmpty(List<dynamic> candidates) {
        for (final c in candidates) {
          final s = c?.toString().trim() ?? '';
          if (s.isNotEmpty) return s;
        }
        return '';
      }

      final resultMap = data['result'] is Map
          ? (data['result'] as Map).map((k, v) => MapEntry(k.toString(), v))
          : const <String, dynamic>{};
      final checkId = firstNonEmpty([data['cmdId'], req?.checkCmdId]);
      if (checkId.isEmpty) return;
      final isManual = _manualStatusChecks.remove(checkId);
      if (!ok) {
        final err = frame['error']?.toString() ?? '';
        if (isManual) {
          _showNotice(err.isNotEmpty ? '核对失败：$err' : '核对失败，请稍后重试');
        }
        _safeNotify();
        return;
      }

      final st = data['status']?.toString() ?? 'unknown';
      final ob = findOutbox(checkId);
      final targetNodeId = (ob != null && ob.nodeId.isNotEmpty) ? ob.nodeId : nodeId;
      final sid = firstNonEmpty([data['sessionId'], resultMap['sessionId'], ob?.sessionId, req?.sessionId]);
      final turnId = firstNonEmpty([data['turnId'], ob?.turnId]);
      final sFile = firstNonEmpty([data['sessionFile'], resultMap['sessionFile'], ob?.sessionFile]);
      final cwd = firstNonEmpty([data['cwd'], resultMap['cwd'], ob?.cwd]);

      if (st == 'completed') {
        _cancelStatusPoll(checkId);
        _statusPollAttempts.remove(checkId);
        if (sid.isNotEmpty) {
          final bound = _bindOutboxToSession(
            cmdId: checkId,
            nodeId: targetNodeId,
            sessionId: sid,
            turnId: turnId,
            sessionFile: sFile,
            cwd: cwd,
            removeFromOutbox: true,
          );
          bound.thread.isRunning = false;
          bound.thread.loadingHistory = true;
          _sendRawCommand(
            cmdId: _nextCmdId(),
            action: 'get_session_history',
            nodeId: targetNodeId,
            sessionId: sid,
            cwd: cwd,
            navGen: _navGen,
            payload: {
              'sessionId': sid,
              if (bound.thread.sessionFile.isNotEmpty) 'sessionFile': bound.thread.sessionFile,
              'limit': 40,
            },
          );
        } else {
          _outbox.removeWhere((x) => x.cmdId == checkId);
          unawaited(_persistOutbox());
          _draftTurns.removeWhere((t) => t.cmdId == checkId);
        }
        if (isManual) {
          _showNotice('核对结果：任务已完成');
        }
      } else if (st == 'failed') {
        final failedErr = firstNonEmpty([data['error'], resultMap['error']]);
        _onDispatchError(
          targetNodeId,
          checkId,
          sid,
          failedErr.isNotEmpty ? failedErr : '对端执行失败',
        );
        return;
      } else if (st == 'running' ||
          st == 'preparing_runtime' ||
          st == 'received' ||
          st == 'queued' ||
          st == 'bound') {
        if (sid.isNotEmpty) {
          final bound = _bindOutboxToSession(
            cmdId: checkId,
            nodeId: targetNodeId,
            sessionId: sid,
            turnId: turnId,
            sessionFile: sFile,
            cwd: cwd,
            stage: st,
          );
          if (st == 'running' || st == 'bound') {
            bound.thread.isRunning = true;
          }
          if (!bound.thread.loadedOnce && !bound.thread.loadingHistory) {
            bound.thread.loadingHistory = true;
            _sendRawCommand(
              cmdId: _nextCmdId(),
              action: 'get_session_history',
              nodeId: targetNodeId,
              sessionId: sid,
              cwd: cwd,
              navGen: _navGen,
              payload: {
                'sessionId': sid,
                if (bound.thread.sessionFile.isNotEmpty) 'sessionFile': bound.thread.sessionFile,
                'limit': 40,
              },
            );
          }
        } else {
          if (ob != null) {
            ob.stage = st;
            ob.error = '';
            unawaited(_persistOutbox());
          }
          for (final dt in _draftTurns) {
            if (dt.cmdId == checkId && dt.stage != 'bound') {
              dt.stage = st;
              dt.error = '';
            }
          }
        }
        _scheduleStatusPoll(checkId, targetNodeId);
        if (isManual) {
          _showNotice('核对结果：${stageDisplayLabel(st)}');
        }
      } else {
        _cancelStatusPoll(checkId);
        _statusPollAttempts.remove(checkId);
        final inOfflineQueue = _fleet.offlineQueue.any(
          (q) => q.id == checkId && (q.nodeId.isEmpty || targetNodeId.isEmpty || q.nodeId == targetNodeId),
        );
        if (inOfflineQueue) {
          if (ob != null) {
            ob.stage = 'queued';
            ob.error = '';
            unawaited(_persistOutbox());
          }
          for (final dt in _draftTurns) {
            if (dt.cmdId == checkId) {
              dt.stage = 'queued';
              dt.error = '';
            }
          }
          _scheduleStatusPoll(checkId, targetNodeId);
          if (isManual) {
            _showNotice('核对结果：仍在离线队列等待节点接收');
          }
        } else {
          if (ob != null) {
            ob.stage = 'unknown';
            ob.error = '对端未找到该任务记录';
            unawaited(_persistOutbox());
          }
          PaDraftTurn? draft;
          for (final dt in _draftTurns) {
            if (dt.cmdId == checkId) {
              draft = dt;
              dt.stage = 'unknown';
              dt.error = '';
            }
          }
          if (draft == null && sid.isNotEmpty) {
            final th = _ensureThread(targetNodeId, sid);
            if (!th.messages.any((m) => m.id == 'unk_$checkId')) {
              th.messages.add(
                PaChatMessage(
                  id: 'unk_$checkId',
                  role: 'system',
                  text: '状态不明：对端未找到该任务记录，请核对后决定是否手动重试',
                  isError: false,
                  retryCmdId: checkId,
                  timestamp: DateTime.now().millisecondsSinceEpoch,
                ),
              );
            }
          }
          if (isManual) {
            _showNotice('核对结果：未找到记录，可点击重试');
          }
        }
      }
      _safeNotify();
      return;
    }

    if (action == 'get_session_history') {
      final sid = data['sessionId']?.toString() ?? req?.sessionId ?? activeSessionId;
      if (sid.isEmpty) return;
      final th = _ensureThread(nodeId, sid);
      th.loadingHistory = false;
      th.loadedOnce = true;
      if (!ok) {
        _showNotice(frame['error']?.toString() ?? '历史加载失败');
        _safeNotify();
        return;
      }
      if (data['sessionFile'] != null) th.sessionFile = data['sessionFile'].toString();
      if (data['cwd'] != null) th.cwd = data['cwd'].toString();
      if (data['permissionMode'] != null &&
          nodeId == _activeNodeId &&
          sid == activeSessionId &&
          (req?.navGen == null || req!.navGen == _navGen)) {
        _permissionMode = data['permissionMode'].toString();
      }
      final inc = (data['messages'] is List ? data['messages'] as List : const [])
          .whereType<Map>()
          .map((e) => PaChatMessage.fromJson(e.map((k, v) => MapEntry(k.toString(), v))))
          .toList();
      final total = int.tryParse((data['total'] ?? data['totalMessages'] ?? inc.length).toString()) ?? inc.length;
      if (req?.older == true) {
        final existingIds = th.messages.map((m) => m.id).toSet();
        th.messages.insertAll(0, inc.where((m) => !existingIds.contains(m.id)));
        th.loadedStart = (th.loadedStart - inc.length).clamp(0, total);
      } else {
        final incIds = inc.map((m) => m.id).toSet();
        final tail = th.isRunning
            ? th.messages.where((m) => m.streaming && !incIds.contains(m.id)).toList()
            : <PaChatMessage>[];
        th.messages
          ..clear()
          ..addAll(inc)
          ..addAll(tail);
        th.loadedStart = (total - inc.length).clamp(0, total);
      }
      th.hasMore = data['hasMore'] == true || data['hasMoreBefore'] == true || th.loadedStart > 0;
      _persistTailCache();
      _safeNotify();
      return;
    }

    if (action == 'dispatch_task' || action == 'send_prompt') {
      if (ok && frame['queuedOffline'] == true) {
        final ob = findOutbox(cmdId);
        if (ob != null) {
          ob.stage = 'queued';
          unawaited(_persistOutbox());
        }
        for (final dt in _draftTurns) {
          if (dt.cmdId == cmdId) dt.stage = 'queued';
        }
        _showNotice('节点离线，已加入中继离线队列');
        _safeNotify();
        return;
      }
      final sid = data['sessionId']?.toString() ?? '';
      if (ok && sid.isNotEmpty) {
        _cancelStatusPoll(cmdId);
        _statusPollAttempts.remove(cmdId);
        _manualStatusChecks.remove(cmdId);
        _draftTurns.removeWhere((t) => t.cmdId == cmdId);
        _outbox.removeWhere((x) => x.cmdId == cmdId);
        unawaited(_persistOutbox());

        final th = _ensureThread(nodeId, sid);
        final sf = data['sessionFile']?.toString() ?? '';
        final cwd = data['cwd']?.toString() ?? '';
        if (sf.isNotEmpty) th.sessionFile = sf;
        if (cwd.isNotEmpty) th.cwd = cwd;

        final uMsg = req?.userMsg;
        if (uMsg != null && !th.messages.any((m) => m.id == uMsg.id)) {
          final insertIdx = th.messages.indexWhere(
            (m) => m.role == 'assistant' && m.timestamp >= uMsg.timestamp - 2000,
          );
          if (insertIdx >= 0) {
            th.messages.insert(insertIdx, uMsg);
          } else {
            th.messages.add(uMsg);
          }
        }
        final sameView = req?.navGen != null && req!.navGen == _navGen;
        if (nodeId == _activeNodeId && sameView && (activeSessionId.isEmpty || activeSessionId == sid)) {
          _sessionByNode[nodeId] = sid;
          unawaited(store.saveSessionByNode(_sessionByNode));
          _syncNode(nodeId);
        }
        if (req?.boundShown != true) {
          _showNotice(
            data['reused'] == true
                ? '⚡ 同会话续聊'
                : data['warmHit'] == true
                    ? '⚡ 热池命中'
                    : '已派发',
          );
        }
        _persistTailCache();
        _safeNotify();
        return;
      }
      if (!ok) {
        _onDispatchError(
          nodeId,
          cmdId,
          req?.sessionId ?? '',
          frame['error']?.toString() ?? '未知错误',
        );
      }
      return;
    }

    if (action == 'get_diff') {
      if (req == null ||
          req.nodeId != _activeNodeId ||
          req.navGen != _navGen ||
          (req.cwd.isNotEmpty && req.cwd.toLowerCase() != currentCwd.toLowerCase())) {
        return;
      }
      _diffLoading = false;
      if (!ok) {
        _diffOverview = PaDiffOverview(
          ok: false,
          cwd: currentCwd,
          branch: '',
          files: const [],
          error: frame['error']?.toString() ?? '获取 Diff 失败',
        );
        _safeNotify();
        return;
      }
      _diffOverview = PaDiffOverview.fromJson(data);
      if (_diffOverview.files.isNotEmpty) {
        loadDiffFile(_diffOverview.files.first.path);
      }
      _safeNotify();
      return;
    }

    if (action == 'get_diff_file') {
      if (req == null ||
          req.nodeId != _activeNodeId ||
          req.navGen != _navGen ||
          (req.cwd.isNotEmpty && req.cwd.toLowerCase() != currentCwd.toLowerCase())) {
        return;
      }
      final fp = data['filePath']?.toString() ?? req.filePath;
      if (fp.isEmpty) return;
      _diffPatches[fp] = ok
          ? (
              loading: false,
              patch: data['patch']?.toString() ?? '',
              truncated: data['truncated'] == true,
              error: '',
            )
          : (
              loading: false,
              patch: '',
              truncated: false,
              error: frame['error']?.toString() ?? '读取补丁失败',
            );
      _safeNotify();
    }
  }

  /// 直接公开给单测与内部事件循环使用
  void onNodeEvent(String nodeId, PaStreamEvent ev) {
    if (ev.sessionId.isEmpty && ev.turnId.isNotEmpty) {
      final list = _preBindBuffer.putIfAbsent(ev.turnId, () => []);
      if (list.length < 200) list.add(ev);
      return;
    }
    final sid = ev.sessionId.isNotEmpty ? ev.sessionId : '__node__';
    final th = _ensureThread(nodeId, sid);

    if (ev.streamId.isNotEmpty && ev.seq != null) {
      if (th.streamId == ev.streamId && ev.seq! <= th.lastSeq) return;
      th.streamId = ev.streamId;
      if (ev.seq! > th.lastSeq) th.lastSeq = ev.seq!;
    }

    PaChatMessage getAssistant(String messageId, [String label = '']) {
      if (messageId.isNotEmpty) {
        for (final m in th.messages) {
          if (m.id == messageId) {
            if (label.isNotEmpty) m.modelLabel = label;
            return m;
          }
        }
      }
      if (th.messages.isNotEmpty &&
          th.messages.last.role == 'assistant' &&
          th.messages.last.streaming) {
        if (label.isNotEmpty) th.messages.last.modelLabel = label;
        return th.messages.last;
      }
      final created = PaChatMessage(
        id: messageId.isNotEmpty ? messageId : 'a_${DateTime.now().microsecondsSinceEpoch}',
        role: 'assistant',
        text: '',
        timestamp: DateTime.now().millisecondsSinceEpoch,
        streaming: true,
        modelLabel: label.isNotEmpty ? label : th.modelLabel,
      );
      th.messages.add(created);
      return created;
    }

    switch (ev.type) {
      case 'status':
        th.isRunning = ev.raw['isRunning'] == true;
        if (!th.isRunning) {
          for (final m in th.messages) {
            m.streaming = false;
            for (final t in m.tools) {
              if (t.status == 'running') t.status = 'done';
            }
          }
        }
        return;
      case 'message_start':
        getAssistant(ev.messageId, ev.raw['modelLabel']?.toString() ?? '');
        return;
      case 'thinking_delta':
      case 'thinking':
        final d = ev.raw['delta']?.toString() ?? ev.raw['thinking']?.toString() ?? '';
        if (d.isEmpty) return;
        getAssistant(ev.messageId).thinking += d;
        return;
      case 'text_delta':
        if (ev.delta.isEmpty) return;
        getAssistant(ev.messageId).text += ev.delta;
        return;
      case 'tool_start':
      case 'tool_execution_start':
        final m = getAssistant(ev.messageId);
        final tid = ev.raw['toolCallId']?.toString() ??
            ev.raw['toolId']?.toString() ??
            't_${DateTime.now().microsecondsSinceEpoch}';
        final tName = ev.raw['toolName']?.toString() ?? ev.raw['name']?.toString() ?? 'tool';
        final args = ev.raw['argsSummary']?.toString() ?? '';
        final existingIdx = m.tools.indexWhere((t) => t.id == tid);
        final nextTool = PaToolExecution(id: tid, name: tName, argsSummary: args, status: 'running');
        if (existingIdx >= 0) {
          m.tools[existingIdx] = nextTool;
        } else {
          m.tools.add(nextTool);
        }
        return;
      case 'tool_update':
      case 'tool_execution_update':
        final tid = ev.raw['toolId']?.toString() ?? ev.raw['toolCallId']?.toString() ?? '';
        for (var i = th.messages.length - 1; i >= 0; i--) {
          for (final t in th.messages[i].tools) {
            if (t.id == tid) {
              t.output = ev.raw['output']?.toString() ?? t.output;
              return;
            }
          }
        }
        return;
      case 'tool_end':
      case 'tool_execution_end':
        final tid = ev.raw['toolId']?.toString() ?? ev.raw['toolCallId']?.toString() ?? '';
        final st = ev.raw['status']?.toString() ??
            (ev.raw['aborted'] == true
                ? 'aborted'
                : ev.raw['isError'] == true
                    ? 'error'
                    : 'done');
        final out = ev.raw['output']?.toString();
        for (var i = th.messages.length - 1; i >= 0; i--) {
          for (final t in th.messages[i].tools) {
            if (t.id == tid) {
              t.status = st;
              if (out != null) t.output = out;
              return;
            }
          }
        }
        return;
      case 'message_end':
        for (final m in th.messages.reversed) {
          if (m.id == ev.messageId || (m.role == 'assistant' && m.streaming)) {
            m.streaming = false;
            if (ev.raw['aborted'] == true) m.aborted = true;
            if (ev.raw['planPending'] == true) m.planPending = true;
            break;
          }
        }
        _persistTailCache();
        return;
      case 'agent_end':
        th.isRunning = false;
        for (final m in th.messages) {
          m.streaming = false;
        }
        if (ev.sessionId.isNotEmpty) {
          final doneIds = _outbox
              .where(
                (x) =>
                    x.nodeId == nodeId &&
                    x.sessionId == ev.sessionId &&
                    (x.stage == 'bound' || x.stage == 'running'),
              )
              .map((x) => x.cmdId)
              .toSet();
          if (doneIds.isNotEmpty) {
            for (final id in doneIds) {
              _cancelStatusPoll(id);
              _statusPollAttempts.remove(id);
              _manualStatusChecks.remove(id);
            }
            _outbox.removeWhere((x) => doneIds.contains(x.cmdId));
            _draftTurns.removeWhere((t) => doneIds.contains(t.cmdId));
            unawaited(_persistOutbox());
          }
        }
        _persistTailCache();
        return;
      case 'approval_requested':
        final rawApp = ev.raw['approval'];
        if (rawApp is Map) {
          final item = PaApprovalItem.fromJson(
            rawApp.map((k, v) => MapEntry(k.toString(), v)),
            fallbackNodeId: nodeId,
          );
          _liveApprovals.putIfAbsent(nodeId, () => {})[item.id] = item;
        }
        return;
      case 'approval_resolved':
        final id = ev.raw['id']?.toString() ?? '';
        if (id.isNotEmpty) {
          _liveApprovals[nodeId]?.remove(id);
          _busyApprovalIds.remove(id);
          _resolvedApprovalAt[id] = DateTime.now().millisecondsSinceEpoch;
        }
        return;
      case 'error':
        final msg = ev.raw['message']?.toString() ?? '';
        if (msg.isNotEmpty) {
          th.messages.add(
            PaChatMessage(
              id: 'err_${DateTime.now().microsecondsSinceEpoch}',
              role: 'system',
              text: '[错误] $msg',
              isError: true,
              timestamp: DateTime.now().millisecondsSinceEpoch,
            ),
          );
        }
        return;
    }
  }

  PaThreadState _ensureThread(String nodeId, String sessionId) {
    return _threads.putIfAbsent('$nodeId:$sessionId', () => PaThreadState(sessionId: sessionId));
  }

  void _persistTailCache() {
    final cache = <String, List<PaChatMessage>>{};
    _threads.forEach((key, th) {
      if (th.sessionId == '__node__' || th.messages.isEmpty) return;
      cache[key] = th.messages;
    });
    unawaited(store.saveTailCache(cache));
  }

  void _showNotice(String text, {bool isError = false}) {
    _noticeText = text;
    _noticeIsError = isError;
    _noticeTimer?.cancel();
    _noticeTimer = Timer(const Duration(seconds: 3), () {
      _noticeText = '';
      _noticeIsError = false;
      _safeNotify();
    });
    _safeNotify();
  }

  void _safeNotify() {
    if (!_disposed) notifyListeners();
  }

  @override
  void dispose() {
    _disposed = true;
    _pairPollTimer?.cancel();
    _noticeTimer?.cancel();
    _cancelAllStatusPolls(resetAttempts: true);
    _manualStatusChecks.clear();
    for (final p in _pendingCmds.values) {
      p.timer?.cancel();
    }
    _pendingCmds.clear();
    unawaited(_frameSub.cancel());
    unawaited(_statusSub.cancel());
    _rtcChannel.removeListener(_onRtcChanged);
    _rtcChannel.dispose();
    transport.dispose();
    super.dispose();
  }
}
