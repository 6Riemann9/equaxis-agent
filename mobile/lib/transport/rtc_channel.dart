import 'dart:async';
import 'package:flutter/foundation.dart';

enum PaRtcState { idle, negotiating, connected, fallbackRelay }

const Duration kPaRtcHandshakeTimeout = Duration(milliseconds: 2500);

/// WebRTC 直连仅允许只读指令，派单与审批继续走已签名/幂等 WSS 通道（单路径原则）
const Set<String> kRtcReadOnlyActions = {
  'get_status',
  'list_sessions',
  'get_session_history',
  'get_models',
  'get_diff',
  'get_diff_file',
  'resume_session',
  'dispatch_status',
  'prewarm',
};

/// 对原生 RTCPeerConnection 的轻量适配接口（缺省为 Noop 回退实现，便于纯 Dart 单测与可控引入）
abstract class PaRtcPeerAdapter {
  Future<Map<String, dynamic>?> createOffer(String connGen);
  Future<void> applyAnswer(String connGen, Map<String, dynamic> sdp);
  Future<void> addCandidate(String connGen, Map<String, dynamic> candidate);
  bool sendDataFrame(Map<String, dynamic> frame);
  Future<void> close();
}

class NoopPaRtcPeerAdapter implements PaRtcPeerAdapter {
  @override
  Future<Map<String, dynamic>?> createOffer(String connGen) async => null;

  @override
  Future<void> applyAnswer(String connGen, Map<String, dynamic> sdp) async {}

  @override
  Future<void> addCandidate(String connGen, Map<String, dynamic> candidate) async {}

  @override
  bool sendDataFrame(Map<String, dynamic> frame) => false;

  @override
  Future<void> close() async {}
}

/// 可选认证 WebRTC DataChannel 协调器：
/// - 后台建立通道，不阻塞 WSS 收发与审批
/// - 2.5s 未就绪自动静默回退 WSS
/// - 严格核对 connGen 与对端有效期，禁止过期信令或审批直连
class PaRtcChannel extends ChangeNotifier {
  PaRtcChannel({
    PaRtcPeerAdapter? adapter,
    this.handshakeTimeout = kPaRtcHandshakeTimeout,
  })  : _adapter = adapter ?? NoopPaRtcPeerAdapter(),
        _enabled = adapter != null && adapter is! NoopPaRtcPeerAdapter;

  final PaRtcPeerAdapter _adapter;
  final Duration handshakeTimeout;

  PaRtcState _state = PaRtcState.idle;
  bool _enabled;
  String _activeNodeId = '';
  String _activeConnGen = '';
  String _targetDeviceId = '';
  Timer? _timeoutTimer;
  int _genSeq = 0;

  final Map<String, ({String streamId, int lastSeq})> _seqCursor = {};

  /// 当前运行环境是否已接入真实原生 WebRTC PeerConnection 适配器（非 Noop 回退）。
  bool get isSupported => _adapter is! NoopPaRtcPeerAdapter;
  PaRtcState get state => _state;
  bool get enabled => isSupported && _enabled;
  String get activeNodeId => _activeNodeId;
  String get activeConnGen => _activeConnGen;
  String get badgeLabel => isSupported && _state == PaRtcState.connected ? '直连' : '中继';

  void setEnabled(bool nextEnabled) {
    final effective = isSupported && nextEnabled;
    if (_enabled == effective) return;
    _enabled = effective;
    if (!effective) {
      unawaited(closeSession(fallback: false));
    }
    notifyListeners();
  }

  /// 判断当前指令是否应走直连通道：审批动作永远强制回退 WSS，绝不双发
  bool shouldUseDirect(String action, String nodeId) {
    if (action == 'resolve_approval' || action == 'approve_action' || action == 'dispatch_task') {
      return false;
    }
    return _enabled &&
        _state == PaRtcState.connected &&
        _activeNodeId.isNotEmpty &&
        _activeNodeId == nodeId &&
        kRtcReadOnlyActions.contains(action);
  }

  /// 跨通道事件流按 (sessionId, streamId, seq) 单调递增去重
  bool acceptStreamSeq(String sessionId, String streamId, int? seq) {
    if (sessionId.isEmpty || streamId.isEmpty || seq == null) return true;
    final prev = _seqCursor[sessionId];
    if (prev != null && prev.streamId == streamId && seq <= prev.lastSeq) {
      return false;
    }
    _seqCursor[sessionId] = (streamId: streamId, lastSeq: seq);
    return true;
  }

  Future<void> startNegotiation({
    required String nodeId,
    required String targetDeviceId,
    required bool nodeSupportsRtc,
    required bool Function(Map<String, dynamic> signalFrame) sendWsSignal,
  }) async {
    if (!_enabled || !nodeSupportsRtc || nodeId.isEmpty) {
      await closeSession(fallback: false);
      return;
    }
    if (_activeNodeId == nodeId &&
        (_state == PaRtcState.connected || _state == PaRtcState.negotiating)) {
      return;
    }

    await closeSession(fallback: false);
    _genSeq += 1;
    final connGen = 'mrtc_${DateTime.now().millisecondsSinceEpoch.toRadixString(36)}_$_genSeq';
    _activeNodeId = nodeId;
    _targetDeviceId = targetDeviceId.isNotEmpty ? targetDeviceId : nodeId;
    _activeConnGen = connGen;
    _state = PaRtcState.negotiating;
    notifyListeners();

    _timeoutTimer = Timer(handshakeTimeout, () {
      if (_activeConnGen == connGen && _state != PaRtcState.connected) {
        unawaited(closeSession(fallback: true));
      }
    });

    final offer = await _adapter.createOffer(connGen);
    if (offer == null || _activeConnGen != connGen) {
      await closeSession(fallback: true);
      return;
    }
    final sent = sendWsSignal({
      'type': 'rtc_signal',
      'connGen': connGen,
      'targetDeviceId': _targetDeviceId,
      'targetNodeId': nodeId,
      'signalType': 'offer',
      'payload': offer,
      'expiresAt': DateTime.now().millisecondsSinceEpoch + 25000,
    });
    if (!sent && _activeConnGen == connGen) {
      await closeSession(fallback: true);
    }
  }

  Future<void> handleSignal(Map<String, dynamic> frame) async {
    final connGen = frame['connGen']?.toString() ?? '';
    if (connGen.isEmpty || connGen != _activeConnGen) return;

    final expiresRaw = frame['expiresAt'];
    final expiresAt = expiresRaw is num ? expiresRaw.toInt() : int.tryParse('$expiresRaw');
    if (expiresAt != null && expiresAt <= DateTime.now().millisecondsSinceEpoch) {
      return;
    }

    final signalType = frame['signalType']?.toString() ?? '';
    final payload = frame['payload'];
    if (signalType == 'bye') {
      await closeSession(fallback: true);
      return;
    }
    if (signalType == 'answer' && payload is Map) {
      await _adapter.applyAnswer(
        connGen,
        payload.map((k, v) => MapEntry(k.toString(), v)),
      );
      return;
    }
    if (signalType == 'candidate' && payload is Map) {
      await _adapter.addCandidate(
        connGen,
        payload.map((k, v) => MapEntry(k.toString(), v)),
      );
    }
  }

  void handleSignalError(Map<String, dynamic> frame) {
    final connGen = frame['connGen']?.toString() ?? '';
    if (connGen.isEmpty || connGen == _activeConnGen) {
      unawaited(closeSession(fallback: true));
    }
  }

  void markConnected(String connGen) {
    if (connGen != _activeConnGen || !_enabled) return;
    _timeoutTimer?.cancel();
    _timeoutTimer = null;
    _state = PaRtcState.connected;
    notifyListeners();
  }

  bool sendDirectCommand(Map<String, dynamic> frame) {
    if (_state != PaRtcState.connected) return false;
    final ok = _adapter.sendDataFrame(frame);
    if (!ok) {
      unawaited(closeSession(fallback: true));
    }
    return ok;
  }

  Future<void> closeSession({required bool fallback}) async {
    _timeoutTimer?.cancel();
    _timeoutTimer = null;
    _activeConnGen = '';
    _targetDeviceId = '';
    _state = fallback ? PaRtcState.fallbackRelay : PaRtcState.idle;
    await _adapter.close();
    notifyListeners();
  }

  /// 登出、吊销或身份切换时彻底重置通道代际、游标与当前目标节点
  void reset() {
    _timeoutTimer?.cancel();
    _timeoutTimer = null;
    _genSeq += 1;
    _activeConnGen = '';
    _activeNodeId = '';
    _targetDeviceId = '';
    _seqCursor.clear();
    _state = PaRtcState.idle;
    unawaited(_adapter.close());
    notifyListeners();
  }

  @override
  void dispose() {
    _timeoutTimer?.cancel();
    unawaited(_adapter.close());
    super.dispose();
  }
}
