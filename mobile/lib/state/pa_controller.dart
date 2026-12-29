import 'dart:async';
import 'package:flutter/foundation.dart';
import '../models/pa_protocol.dart';
import '../storage/local_store.dart';
import '../theme/equaxis_theme.dart';
import '../transport/pa_transport.dart';
import '../transport/stream_seq_guard.dart';

part 'pa_controller_models.dart';
part 'pa_controller_storage.dart';
part 'pa_controller_auth_nav.dart';
part 'pa_controller_dispatch.dart';
part 'pa_controller_transport.dart';
part 'pa_controller_results.dart';

/// Mobile 核心状态控制器：本地秒开、配对授权、早绑队列、加密 WSS 断线补齐、审批、文件浏览与 Diff
class PaController extends ChangeNotifier {
  PaController({
    required this.store,
    required this.transport,
    StreamSeqDeduplicator? streamSeqGuard,
    this.commandTimeout = const Duration(seconds: 25),
    this.statusPollDelays = const [
      Duration(seconds: 2),
      Duration(seconds: 4),
      Duration(seconds: 8),
      Duration(seconds: 15),
      Duration(seconds: 30),
    ],
  }) : _streamSeqGuard = streamSeqGuard ?? StreamSeqDeduplicator() {
    _frameSub = transport.frames.listen((frame) => _handleFrame(frame));
    _statusSub = transport.statusStream.listen((st) => _handleTransportStatus(st));
    _restoreFromLocal();
  }

  final PaLocalStore store;
  final PaTransportClient transport;
  final StreamSeqDeduplicator _streamSeqGuard;
  final Duration commandTimeout;
  final List<Duration> statusPollDelays;

  late final StreamSubscription<Map<String, dynamic>> _frameSub;
  late final StreamSubscription<PaTransportStatus> _statusSub;
  final StreamController<Map<String, dynamic>> _personalSyncFramesCtrl =
      StreamController<Map<String, dynamic>>.broadcast();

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
  bool _isSyncing = false;
  int _seqCounter = 0;
  int _navGen = 0;
  int _authGen = 0;
  int _pairGen = 0;
  int _diffReqGen = 0;
  int _filesReqGen = 0;
  int _fileReadReqGen = 0;
  int _draftInjectVersion = 0;
  bool _pairPollInFlight = false;
  final Set<String> _checkedArchiveNodeIds = {};
  final Set<String> _staleAuthCmdIds = {};
  Future<void> _pendingAccountReset = Future<void>.value();
  Future<void> _pendingDraftWrite = Future<void>.value();
  Future<void> _pendingOutboxWrite = Future<void>.value();
  void Function()? _draftFlushHandler;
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
  bool _diffStaged = false;
  bool _diffLoading = false;

  PaRemoteFilesOverview _filesOverview =
      const PaRemoteFilesOverview(ok: true, root: '', dirPath: '', nodes: []);
  String _currentFilesDirPath = '';
  bool _filesLoading = false;
  final Map<String, PaRemoteFilesOverview> _filesCacheByDir = {};
  PaRemoteFileReadState _fileContent = const PaRemoteFileReadState.empty();
  String _selectedFilePath = '';
  final Map<String, PaRemoteFileReadState> _fileReadCache = {};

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
  PaTransportStatus get transportStatus => transport.currentStatus;
  Stream<Map<String, dynamic>> get personalSyncFrames => _personalSyncFramesCtrl.stream;

  /// 通过已鉴权的独立通道发送个人加密同步帧（严禁混入 fleet_state）
  bool sendPersonalSyncFrame(Map<String, dynamic> frame) {
    if (_disposed || !isAuthenticated) return false;
    final type = frame['type']?.toString() ?? '';
    if (!type.startsWith('personal_sync_')) return false;
    if (transport.currentStatus.phase != PaConnectionPhase.open) return false;
    return transport.sendFrame(frame);
  }
  int get reconnectAttemptCount => transport.currentStatus.reconnectAttempts;
  bool get isConnectionRevoked => transport.currentStatus.revoked;
  String get transportBadge => 'WSS';
  StreamSeqDeduplicator get streamSeqGuard => _streamSeqGuard;
  bool get isSyncing => _isSyncing;
  String get activeNodeId => _activeNodeId;
  int get authGen => _authGen;
  int get draftInjectVersion => _draftInjectVersion;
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
  bool get diffStaged => _diffStaged;
  String get selectedDiffPath => _selectedDiffPath;
  Map<String, ({bool loading, String patch, bool truncated, String error})> get diffPatches =>
      _diffPatches;

  static String diffPatchCacheKey(String filePath, {bool staged = false}) =>
      '${staged ? 'staged' : 'working'}::$filePath';

  ({bool loading, String patch, bool truncated, String error})? diffPatchFor(
    String filePath, {
    bool staged = false,
  }) =>
      _diffPatches[diffPatchCacheKey(filePath, staged: staged)];

  PaRemoteFilesOverview get filesOverview => _filesOverview;
  String get currentFilesDirPath => _currentFilesDirPath;
  bool get filesLoading => _filesLoading;
  PaRemoteFileReadState get fileContent => _fileContent;
  String get selectedFilePath => _selectedFilePath;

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
    final cwdKey = normalizeWorkspacePathKey(currentCwd);
    return _draftTurns
        .where(
          (t) =>
              t.nodeId == _activeNodeId &&
              (cwdKey.isEmpty || normalizeWorkspacePathKey(t.cwd) == cwdKey),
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
    if (activeDraftTurns.any(
      (t) => t.stage != 'failed' && t.stage != 'unknown' && t.stage != 'queued',
    )) {
      return true;
    }
    final sid = activeSessionId;
    final node = currentNode;
    if (sid.isNotEmpty && node != null) {
      return node.sessions.any((s) => s.sessionId == sid && s.isRunning);
    }
    return false;
  }

  List<PaModelDescriptor> get currentModels =>
      _modelsByNode[_activeNodeId]?.models ?? const [];

  String nodeNameFor(String nodeId) {
    for (final n in _fleet.nodes) {
      if (n.nodeId == nodeId) return n.name;
    }
    return nodeId;
  }

  static String _approvalKey(String nodeId, String approvalId) =>
      nodeId.isEmpty ? approvalId : '$nodeId:$approvalId';

  List<PaApprovalItem> approvalsForNode(PaNodeInfo node) {
    if (!node.online) return const [];
    final now = DateTime.now().millisecondsSinceEpoch;
    final byId = <String, PaApprovalItem>{};
    for (final a in node.pendingApprovals) {
      final scopedResolvedAt = _resolvedApprovalAt[_approvalKey(node.nodeId, a.id)];
      final legacyResolvedAt = _resolvedApprovalAt[a.id];
      final resolvedAt = scopedResolvedAt ?? legacyResolvedAt;
      if (resolvedAt != null && now - resolvedAt <= 3000) continue;
      byId[a.id] = a;
    }
    final live = _liveApprovals[node.nodeId];
    if (live != null) {
      live.forEach((id, item) {
        final scopedResolvedAt = _resolvedApprovalAt[_approvalKey(node.nodeId, id)];
        final legacyResolvedAt = _resolvedApprovalAt[id];
        final resolvedAt = scopedResolvedAt ?? legacyResolvedAt;
        if (resolvedAt != null && now - resolvedAt <= 3000) return;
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

  bool isApprovalBusy(String approvalId, {String? nodeId}) {
    if (nodeId != null && nodeId.isNotEmpty) {
      return _busyApprovalIds.contains(_approvalKey(nodeId, approvalId)) ||
          _busyApprovalIds.contains(approvalId);
    }
    if (_busyApprovalIds.contains(approvalId)) return true;
    final suffix = ':$approvalId';
    return _busyApprovalIds.any((k) => k.endsWith(suffix));
  }

  /// 注册前台草稿编辑框的同步刷盘钩子，确保退出登录或被 1008 吊销前不丢防抖中的文字
  void setDraftFlushHandler(void Function()? handler) {
    _draftFlushHandler = handler;
  }

  List<PaSessionSummary> get mergedSessions {
    final node = currentNode;
    if (node == null) return const [];
    final list = <PaSessionSummary>[];
    final byId = <String, int>{};
    final activeCwdKey = normalizeWorkspacePathKey(currentCwd);
    bool matchesCwd(String sCwd) =>
        activeCwdKey.isEmpty || sCwd.isEmpty || normalizeWorkspacePathKey(sCwd) == activeCwdKey;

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
    unawaited(_personalSyncFramesCtrl.close());
    _streamSeqGuard.reset();
    transport.dispose();
    super.dispose();
  }
}
