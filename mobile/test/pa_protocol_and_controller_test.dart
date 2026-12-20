import 'dart:async';
import 'package:equaxis_mobile/models/pa_protocol.dart';
import 'package:equaxis_mobile/state/pa_controller.dart';
import 'package:equaxis_mobile/storage/local_store.dart';
import 'package:equaxis_mobile/theme/equaxis_theme.dart';
import 'package:equaxis_mobile/transport/pa_transport.dart';
import 'package:material_ui/material_ui.dart';
import 'package:flutter_test/flutter_test.dart';

class FakePaTransportClient implements PaTransportClient {
  final _framesCtrl = StreamController<Map<String, dynamic>>.broadcast();
  final _statusCtrl = StreamController<PaTransportStatus>.broadcast();
  final List<Map<String, dynamic>> sentFrames = [];
  PaTransportStatus _status = const PaTransportStatus(phase: PaConnectionPhase.idle);
  int reconnectNowCalls = 0;
  int connectCalls = 0;

  void emitFrame(Map<String, dynamic> frame) => _framesCtrl.add(frame);

  void emitStatus(PaTransportStatus st) {
    _status = st;
    _statusCtrl.add(st);
  }

  @override
  Stream<Map<String, dynamic>> get frames => _framesCtrl.stream;

  @override
  Stream<PaTransportStatus> get statusStream => _statusCtrl.stream;

  @override
  PaTransportStatus get currentStatus => _status;

  @override
  Future<void> connect({required String relayUrl, required String token}) async {
    connectCalls += 1;
    emitStatus(const PaTransportStatus(phase: PaConnectionPhase.open));
  }

  @override
  Future<void> reconnectNow() async {
    if (_status.revoked) return;
    reconnectNowCalls += 1;
    emitStatus(
      PaTransportStatus(
        phase: PaConnectionPhase.open,
        reconnectAttempts: reconnectNowCalls,
      ),
    );
  }

  @override
  Future<void> disconnect() async {
    emitStatus(const PaTransportStatus(phase: PaConnectionPhase.idle));
  }

  @override
  bool sendFrame(Map<String, dynamic> frame) {
    if (_status.phase != PaConnectionPhase.open) return false;
    sentFrames.add(frame);
    return true;
  }

  @override
  void setForeground(bool visible) {}

  @override
  Future<({String pairId, String verifyCode, String expiresAt})> claimPair({
    required String relayUrl,
    required String deviceId,
    required String deviceName,
    String? pairId,
    String? pairCode,
  }) async {
    return (pairId: pairId ?? 'pr_test_1', verifyCode: '4289', expiresAt: '2099-01-01T00:00:00Z');
  }

  @override
  Future<({String status, String? deviceToken, String? deviceId})> readPairStatus({
    required String relayUrl,
    required String pairId,
    required String deviceId,
  }) async {
    return (status: 'approved', deviceToken: 'eqdv_test_token', deviceId: deviceId);
  }

  @override
  Future<PaPairingTicket> createPairTicket({
    required String relayUrl,
    required String token,
    required String deviceId,
  }) async {
    return const PaPairingTicket(
      pairId: 'pr_gen_1',
      pairCode: '654321',
      pairUrl: '#pair=pr_gen_1',
      expiresAt: '2099-01-01T00:00:00Z',
    );
  }

  @override
  Future<void> approvePair({required String relayUrl, required String token, required String pairId}) async {}

  @override
  Future<void> rejectPair({required String relayUrl, required String token, required String pairId}) async {}

  @override
  Future<({List<PaAuthorizedDevice> devices, List<PaPendingPairRequest> pendingPairs})> listDevices({
    required String relayUrl,
    required String token,
  }) async {
    return (devices: const <PaAuthorizedDevice>[], pendingPairs: const <PaPendingPairRequest>[]);
  }

  @override
  Future<void> revokeDevice({required String relayUrl, required String token, required String deviceId}) async {}

  @override
  void dispose() {
    _framesCtrl.close();
    _statusCtrl.close();
  }
}

void main() {
  test('桌面三套主题色值与圆角与 globals.css 精确一致', () {
    expect(EquaxisPalette.obsidian.canvas, const Color(0xFF191B20));
    expect(EquaxisPalette.obsidian.accent, const Color(0xFF7DCFB6));
    expect(EquaxisPalette.celadon.canvas, const Color(0xFFFBFCFD));
    expect(EquaxisPalette.celadon.accent, const Color(0xFF2E6485));
    expect(EquaxisPalette.atelier.canvas, const Color(0xFFF7F5EF));
    expect(EquaxisPalette.atelier.accent, const Color(0xFFA8411D));
    expect(kEquaxisCtrlRadius, 6.0);
    expect(kEquaxisCardRadius, 10.0);
  });

  test('parsePairInputText 正确提取 #pair=、relay 与旧版 #token=', () {
    final p1 = parsePairInputText('https://relay.example.com/#pair=pr_abc123&relay=https%3A%2F%2Fcustom.example.com');
    expect(p1.pairId, 'pr_abc123');
    expect(p1.relayUrl, 'https://custom.example.com');

    final p2 = parsePairInputText('https://relay.example.com/#token=eqpa_legacy');
    expect(p2.token, 'eqpa_legacy');
    expect(p2.relayUrl, 'https://relay.example.com');
  });

  test('离线旧节点自动切在线 + turn_bound 提前绑定不重复气泡 + 新对话失败保留重试', () async {
    final kv = MemoryKvBackend();
    final store = PaLocalStore(kv);
    await store.saveRelayUrl('https://relay.local');
    await store.saveToken('eqdv_123');
    await store.saveLastNodeId('old-pc');

    final transport = FakePaTransportClient();
    final ctrl = PaController(store: store, transport: transport);
    addTearDown(ctrl.dispose);

    // 1) fleet_state 到来：记住的 old-pc 离线，自动切至在线 node-win
    transport.emitFrame({
      'type': 'fleet_state',
      'nodes': [
        {
          'nodeId': 'old-pc',
          'name': '旧电脑',
          'platform': 'win32',
          'online': false,
          'projects': [],
        },
        {
          'nodeId': 'node-win',
          'name': '主力台式机',
          'platform': 'win32',
          'online': true,
          'runningCount': 1,
          'projects': [
            {'name': 'equaxis', 'path': 'C:/work/equaxis'}
          ],
          'warmPool': {'ready': true, 'warming': false, 'hits': 2, 'misses': 0, 'cwd': 'C:/work/equaxis'},
        },
      ],
      'offlineQueue': [],
    });
    await Future<void>.delayed(const Duration(milliseconds: 20));
    expect(ctrl.activeNodeId, 'node-win');

    // 2) 新对话派单：outbox 先持久化，收到 dispatch_ack -> turn_bound -> 延迟 cmd_result，无重复气泡
    final sentOk = await ctrl.dispatchPrompt('梳理架构');
    expect(sentOk, isTrue);
    final dispatchCmd = transport.sentFrames.lastWhere((f) => f['action'] == 'dispatch_task');
    final cmdId = dispatchCmd['cmdId'] as String;

    transport.emitFrame({'type': 'dispatch_ack', 'cmdId': cmdId, 'nodeId': 'node-win', 'stage': 'received'});
    await Future<void>.delayed(const Duration(milliseconds: 10));
    expect(ctrl.findOutbox(cmdId)?.stage, 'received');

    // 早到的流式正文按 turnId 暂存，turn_bound 后自动接入并显示
    transport.emitFrame({
      'type': 'node_events',
      'nodeId': 'node-win',
      'events': [
        {'type': 'text_delta', 'turnId': 't_early', 'messageId': 'm_1', 'seq': 1, 'streamId': 'st_1', 'delta': '先到的文本 '}
      ],
    });
    transport.emitFrame({
      'type': 'turn_bound',
      'cmdId': cmdId,
      'nodeId': 'node-win',
      'sessionId': 'sess_1',
      'turnId': 't_early',
      'cwd': 'C:/work/equaxis',
    });
    // 再发一条重复 seq=1（应被去重）与新 seq=2
    transport.emitFrame({
      'type': 'node_events',
      'nodeId': 'node-win',
      'events': [
        {'type': 'text_delta', 'sessionId': 'sess_1', 'messageId': 'm_1', 'seq': 1, 'streamId': 'st_1', 'delta': '先到的文本 '},
        {'type': 'text_delta', 'sessionId': 'sess_1', 'messageId': 'm_1', 'seq': 2, 'streamId': 'st_1', 'delta': '后续文本'}
      ],
    });
    // 迟到的 cmd_result
    transport.emitFrame({
      'type': 'cmd_result',
      'cmdId': cmdId,
      'nodeId': 'node-win',
      'action': 'dispatch_task',
      'ok': true,
      'data': {'sessionId': 'sess_1', 'cwd': 'C:/work/equaxis', 'warmHit': true},
    });
    await Future<void>.delayed(const Duration(milliseconds: 20));

    expect(ctrl.activeSessionId, 'sess_1');
    final userCount = ctrl.visibleMessages.where((m) => m.role == 'user' && m.text == '梳理架构').length;
    expect(userCount, 1);
    final assistantMsg = ctrl.visibleMessages.firstWhere((m) => m.role == 'assistant');
    expect(assistantMsg.text, '先到的文本 后续文本');
    expect(ctrl.outbox, isEmpty);

    // 3) 切到新对话后派单失败，应就地保留气泡并可用同一 cmdId 重试
    ctrl.startNewSession();
    expect(ctrl.activeSessionId, isEmpty);
    await ctrl.dispatchPrompt('新对话报错测试');
    final failCmd = transport.sentFrames.lastWhere((f) => f['action'] == 'dispatch_task');
    final failCmdId = failCmd['cmdId'] as String;

    transport.emitFrame({
      'type': 'cmd_result',
      'cmdId': failCmdId,
      'nodeId': 'node-win',
      'action': 'dispatch_task',
      'ok': false,
      'error': 'model offline',
    });
    await Future<void>.delayed(const Duration(milliseconds: 20));

    expect(ctrl.visibleMessages.any((m) => m.role == 'user' && m.text == '新对话报错测试'), isTrue);
    expect(ctrl.visibleMessages.any((m) => m.retryCmdId == failCmdId), isTrue);

    ctrl.retryOutboxCommand(failCmdId);
    final retriedCmd = transport.sentFrames.lastWhere((f) => f['action'] == 'dispatch_task');
    expect(retriedCmd['cmdId'], failCmdId);

    // 4) 1008 设备撤销应清凭据并退回未认证态
    transport.emitStatus(
      const PaTransportStatus(phase: PaConnectionPhase.closed, revoked: true, closeCode: 1008, error: 'revoked'),
    );
    await Future<void>.delayed(const Duration(milliseconds: 20));
    expect(ctrl.isAuthenticated, isFalse);
  });
}
