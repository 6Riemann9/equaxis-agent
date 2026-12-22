import 'dart:async';
import 'dart:convert';
import 'package:equaxis_mobile/main.dart';
import 'package:equaxis_mobile/models/pa_protocol.dart';
import 'package:equaxis_mobile/state/pa_controller.dart';
import 'package:equaxis_mobile/storage/local_store.dart';
import 'package:equaxis_mobile/theme/equaxis_theme.dart';
import 'package:equaxis_mobile/transport/pa_transport.dart';
import 'package:material_ui/material_ui.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'pa_protocol_and_controller_test.dart';

class ThrowingStorageKvBackend extends MemoryKvBackend {
  bool throwOnOutboxWrite = false;
  bool failOnTokenWrite = false;

  @override
  Future<bool> setString(String key, String value) async {
    if (key == 'eq.pa.outbox' && throwOnOutboxWrite) {
      throw StateError('disk full on outbox write');
    }
    if (key == 'eq.pa.token' && failOnTokenWrite) {
      return false;
    }
    return super.setString(key, value);
  }
}

class ThrowingSaveOutboxStore extends PaLocalStore {
  ThrowingSaveOutboxStore(super.kv);
  bool shouldThrowOnSaveOutbox = false;

  @override
  Future<bool> saveOutbox(List<PaOutboxItem> items) async {
    if (shouldThrowOnSaveOutbox) {
      throw StateError('simulated store saveOutbox exception');
    }
    return super.saveOutbox(items);
  }
}

class _SlowClaimTransport extends FakePaTransportClient {
  int claimCalls = 0;
  final Completer<({String pairId, String verifyCode, String expiresAt})> claimCompleter =
      Completer<({String pairId, String verifyCode, String expiresAt})>();

  @override
  Future<({String pairId, String verifyCode, String expiresAt})> claimPair({
    required String relayUrl,
    required String deviceId,
    required String deviceName,
    String? pairId,
    String? pairCode,
  }) {
    claimCalls += 1;
    return claimCompleter.future;
  }

  @override
  Future<({String status, String? deviceToken, String? deviceId})> readPairStatus({
    required String relayUrl,
    required String pairId,
    required String deviceId,
  }) async {
    return (status: 'pending_approval', deviceToken: null, deviceId: deviceId);
  }
}

class QueuedOutboxKvBackend extends MemoryKvBackend {
  final List<Completer<bool>> _gateQueue = [];
  int failNextOutboxWrites = 0;

  void enqueueGate(Completer<bool> c) => _gateQueue.add(c);

  @override
  Future<bool> setString(String key, String value) async {
    if (key == 'eq.pa.outbox') {
      if (_gateQueue.isNotEmpty) {
        final gate = _gateQueue.removeAt(0);
        final ok = await gate.future;
        if (!ok) return false;
        return super.setString(key, value);
      }
      if (failNextOutboxWrites > 0) {
        failNextOutboxWrites -= 1;
        return false;
      }
    }
    return super.setString(key, value);
  }
}

void emitTwoProjectFleet(FakePaTransportClient transport, {String nodeId = 'win-1'}) {
  transport.emitFrame({
    'type': 'fleet_state',
    'nodes': [
      {
        'nodeId': nodeId,
        'name': '主机 $nodeId',
        'platform': 'win32',
        'online': true,
        'projects': [
          {'name': 'projA', 'path': 'C:/work/projA'},
          {'name': 'projB', 'path': 'C:/work/projB'},
        ],
      },
    ],
    'offlineQueue': [],
  });
}

void main() {
  group('#243-02 异步派单与上下文切换草稿保护', () {
    test('A 项目派单 saveOutbox 期间切到有草稿的 B，B 草稿不被清空且保留原上下文版本', () async {
      final kv = QueuedOutboxKvBackend();
      final store = PaLocalStore(kv);
      await store.saveRelayUrl('https://relay.local');
      await store.saveToken('eqdv_token_a');

      final transport = FakePaTransportClient();
      final ctrl = PaController(store: store, transport: transport);
      addTearDown(ctrl.dispose);

      emitTwoProjectFleet(transport);
      await Future<void>.delayed(const Duration(milliseconds: 10));

      // 先为 projB 与 projA 各自准备草稿
      await ctrl.selectProject('C:/work/projB');
      await ctrl.saveCurrentDraft('B draft must survive');
      await ctrl.selectProject('C:/work/projA');
      await ctrl.saveCurrentDraft('A prompt');

      // 阻塞 A 的 outbox 写入
      final gateA = Completer<bool>();
      kv.enqueueGate(gateA);
      final dispatchFuture = ctrl.dispatchPrompt('A prompt');
      await Future<void>.delayed(const Duration(milliseconds: 5));

      // 写入完成前切到 B
      await ctrl.selectProject('C:/work/projB');
      expect(ctrl.currentDraftText, 'B draft must survive');

      // 放行 A 的写入
      gateA.complete(true);
      expect(await dispatchFuture, isTrue);

      // B 的草稿完好保留，A 的原草稿已被清除
      expect(ctrl.currentCwd, 'C:/work/projB');
      expect(ctrl.currentDraftText, 'B draft must survive');
      await ctrl.selectProject('C:/work/projA');
      expect(ctrl.currentDraftText, '');
    });

    test('派单写入期间同项目继续输入修改草稿时，不得清除已更新的新文本', () async {
      final kv = QueuedOutboxKvBackend();
      final store = PaLocalStore(kv);
      await store.saveRelayUrl('https://relay.local');
      await store.saveToken('eqdv_token_edit');

      final transport = FakePaTransportClient();
      final ctrl = PaController(store: store, transport: transport);
      addTearDown(ctrl.dispose);

      emitTwoProjectFleet(transport);
      await Future<void>.delayed(const Duration(milliseconds: 10));
      await ctrl.selectProject('C:/work/projA');
      await ctrl.saveCurrentDraft('old version');

      final gate = Completer<bool>();
      kv.enqueueGate(gate);
      final fut = ctrl.dispatchPrompt('old version');
      await Future<void>.delayed(const Duration(milliseconds: 5));

      // 用户在保存期间继续补充了新文本
      await ctrl.saveCurrentDraft('old version plus new lines');
      gate.complete(true);
      expect(await fut, isTrue);

      expect(ctrl.currentDraftText, 'old version plus new lines');
    });

    test('在线或离线 saveOutbox 失败时按 cmdId 精确回滚且不误删并发发送的下一条，并保留草稿', () async {
      final kv = QueuedOutboxKvBackend();
      final store = PaLocalStore(kv);
      await store.saveRelayUrl('https://relay.local');
      await store.saveToken('eqdv_token_fail');

      final transport = FakePaTransportClient();
      final ctrl = PaController(store: store, transport: transport);
      addTearDown(ctrl.dispose);

      emitTwoProjectFleet(transport);
      await Future<void>.delayed(const Duration(milliseconds: 10));
      await ctrl.selectProject('C:/work/projA');
      await ctrl.saveCurrentDraft('first fail');

      // 在线状态第 1 笔先挂起、第 2 笔成功，然后第 1 笔持久化失败
      final g1 = Completer<bool>();
      final g2 = Completer<bool>();
      kv.enqueueGate(g1);
      kv.enqueueGate(g2);

      final f1 = ctrl.dispatchPrompt('first fail');
      final f2 = ctrl.dispatchPrompt('second ok');
      g2.complete(true);
      expect(await f2, isTrue);
      g1.complete(false);
      expect(await f1, isFalse);

      // 只剩 second ok 在 outbox 中，first fail 的原草稿保留且未下发 first fail
      expect(ctrl.outbox.length, 1);
      expect(ctrl.outbox.first.prompt, 'second ok');
      expect(ctrl.currentDraftText, 'first fail');
      expect(transport.sentFrames.where((f) => f['payload']?['prompt'] == 'first fail'), isEmpty);

      // 离线状态存储失败同样返回 false 并保留草稿
      transport.emitStatus(const PaTransportStatus(phase: PaConnectionPhase.closed));
      await ctrl.saveCurrentDraft('offline fail draft');
      kv.failNextOutboxWrites = 1;
      expect(await ctrl.dispatchPrompt('offline fail draft'), isFalse);
      expect(ctrl.currentDraftText, 'offline fail draft');
    });

    testWidgets('ChatScreen 异步发送期间切项目到 B，不清空 B 的输入框', (tester) async {
      tester.view.physicalSize = const Size(390, 820);
      tester.view.devicePixelRatio = 1.0;
      addTearDown(tester.view.reset);

      final kv = QueuedOutboxKvBackend();
      final store = PaLocalStore(kv);
      await store.saveRelayUrl('https://relay.local');
      await store.saveToken('eqdv_widget_02');

      final transport = FakePaTransportClient();
      final ctrl = PaController(store: store, transport: transport);
      addTearDown(ctrl.dispose);

      emitTwoProjectFleet(transport);
      await tester.pump();
      await ctrl.selectProject('C:/work/projB');
      await ctrl.saveCurrentDraft('keep B text');
      await ctrl.selectProject('C:/work/projA');

      await tester.pumpWidget(EquaxisMobileApp(controller: ctrl));
      await tester.pump();

      final gate = Completer<bool>();
      kv.enqueueGate(gate);

      await tester.enterText(find.byKey(const Key('chat_prompt_input')), 'send from A');
      await tester.tap(find.byKey(const Key('chat_send_btn')));
      await tester.pump();

      // 在派单 saveOutbox 完成前直接切换上下文到 B，触发控制器监听同步输入框
      await ctrl.selectProject('C:/work/projB');
      await tester.pump();

      var field = tester.widget<TextField>(find.byKey(const Key('chat_prompt_input')));
      expect(field.controller?.text, 'keep B text');

      gate.complete(true);
      await tester.pump(const Duration(milliseconds: 300));

      field = tester.widget<TextField>(find.byKey(const Key('chat_prompt_input')));
      expect(field.controller?.text, 'keep B text');
      expect(ctrl.currentDraftText, 'keep B text');
    });
  });

  group('#243-01 项目与身份切换、退出、撤销、重配对及迟到回调隔离', () {
    test('切换项目隔离 sessions/diff/draftTurns，并屏蔽迟到的旧项目 list_sessions / get_models / get_diff', () async {
      final kv = MemoryKvBackend();
      final store = PaLocalStore(kv);
      await store.saveRelayUrl('https://relay.local');
      await store.saveToken('eqdv_proj_switch');

      final transport = FakePaTransportClient();
      final ctrl = PaController(store: store, transport: transport);
      addTearDown(ctrl.dispose);

      emitTwoProjectFleet(transport);
      await Future<void>.delayed(const Duration(milliseconds: 10));
      transport.sentFrames.clear();
      await ctrl.selectProject('C:/work/projA');

      // 在 projA 发起 list_sessions / get_models / get_diff 与新对话派单
      ctrl.loadDiff();
      await ctrl.dispatchPrompt('task in projA');
      final listACmd = transport.sentFrames.firstWhere((f) => f['action'] == 'list_sessions')['cmdId'] as String;
      final modelsACmd = transport.sentFrames.firstWhere((f) => f['action'] == 'get_models')['cmdId'] as String;
      final diffACmd = transport.sentFrames.firstWhere((f) => f['action'] == 'get_diff')['cmdId'] as String;
      final dispACmd = transport.sentFrames.firstWhere((f) => f['action'] == 'dispatch_task')['cmdId'] as String;

      // 写入 projA 会话数据与 Diff
      transport.emitFrame({
        'type': 'cmd_result',
        'cmdId': listACmd,
        'nodeId': 'win-1',
        'action': 'list_sessions',
        'ok': true,
        'data': {
          'sessions': [
            {
              'sessionId': 'sa-1',
              'sessionFile': 'sa-1.jsonl',
              'cwd': 'C:/work/projA',
              'title': 'ProjA Session',
              'updatedAt': '2026-12-17T01:00:00Z',
            },
          ],
        },
      });
      await Future<void>.delayed(const Duration(milliseconds: 10));
      expect(ctrl.mergedSessions.length, 1);
      expect(ctrl.activeDraftTurns.length, 1);

      // 切换到 projB -> 立即清空旧会话列表、diff、mode、model，且 projA 草稿回合不串入 projB
      await ctrl.selectProject('C:/work/projB');
      expect(ctrl.currentCwd, 'C:/work/projB');
      expect(ctrl.activeDraftTurns, isEmpty);
      expect(ctrl.mergedSessions, isEmpty);
      expect(ctrl.diffOverview.files, isEmpty);
      expect(ctrl.permissionMode, 'default');
      expect(ctrl.selectedModelKey, '');

      // 模拟 projA 迟到的 get_models / get_diff / list_sessions / dispatch_task（无 reqId 也应拦截）
      transport.emitFrame({
        'type': 'cmd_result',
        'cmdId': listACmd,
        'nodeId': 'win-1',
        'action': 'list_sessions',
        'ok': true,
        'data': {
          'sessions': [
            {
              'sessionId': 'sa-late-list',
              'sessionFile': 'sa-late.jsonl',
              'cwd': 'C:/work/projA',
              'title': 'Stale ProjA Session',
              'updatedAt': '2026-12-17T01:05:00Z',
            },
          ],
        },
      });
      transport.emitFrame({
        'type': 'cmd_result',
        'cmdId': modelsACmd,
        'nodeId': 'win-1',
        'action': 'get_models',
        'ok': true,
        'data': {
          'models': [
            {'provider': 'openai', 'id': 'gpt-5', 'name': 'GPT-5', 'configured': true},
          ],
          'defaultProvider': 'openai',
          'defaultModel': 'gpt-5',
        },
      });
      transport.emitFrame({
        'type': 'cmd_result',
        'cmdId': diffACmd,
        'nodeId': 'win-1',
        'action': 'get_diff',
        'ok': true,
        'data': {
          'ok': true,
          'cwd': 'C:/work/projA',
          'branch': 'feat-a',
          'files': [
            {'path': 'a.dart', 'status': 'modified', 'added': 3, 'removed': 1},
          ],
        },
      });
      transport.emitFrame({
        'type': 'cmd_result',
        'cmdId': dispACmd,
        'nodeId': 'win-1',
        'action': 'dispatch_task',
        'ok': true,
        'data': {'sessionId': 'sa-new', 'cwd': 'C:/work/projA'},
      });
      // 无本地 pending 请求的孤立 dispatch_task 响应
      transport.emitFrame({
        'type': 'cmd_result',
        'cmdId': 'orphan_cmd',
        'nodeId': 'win-1',
        'action': 'dispatch_task',
        'ok': true,
        'data': {'sessionId': 'sa-orphan', 'cwd': 'C:/work/projA'},
      });
      await Future<void>.delayed(const Duration(milliseconds: 10));

      expect(ctrl.selectedModelKey, '', reason: '迟到旧项目 get_models 不得写当前模型');
      expect(ctrl.diffOverview.files, isEmpty, reason: '迟到旧项目 get_diff 不得覆盖当前 Diff');
      expect(ctrl.mergedSessions, isEmpty, reason: '迟到旧项目 list_sessions 不得覆盖新项目列表');
      expect(ctrl.activeSessionId, '', reason: '迟到旧项目派单结果不得切走新项目会话');

      // _onDispatchAck 拒绝回退 stage 与跨节点 ack
      await ctrl.dispatchPrompt('ack order check');
      final dispBCmd = transport.sentFrames.lastWhere((f) => f['action'] == 'dispatch_task')['cmdId'] as String;
      transport.emitFrame({'type': 'dispatch_ack', 'cmdId': dispBCmd, 'nodeId': 'wrong-node', 'stage': 'received'});
      await Future<void>.delayed(const Duration(milliseconds: 5));
      expect(ctrl.findOutbox(dispBCmd)?.stage, 'sending');

      transport.emitFrame({'type': 'dispatch_ack', 'cmdId': dispBCmd, 'nodeId': 'win-1', 'stage': 'preparing_runtime'});
      await Future<void>.delayed(const Duration(milliseconds: 5));
      expect(ctrl.findOutbox(dispBCmd)?.stage, 'preparing_runtime');

      transport.emitFrame({'type': 'dispatch_ack', 'cmdId': dispBCmd, 'nodeId': 'win-1', 'stage': 'received'});
      await Future<void>.delayed(const Duration(milliseconds: 5));
      expect(ctrl.findOutbox(dispBCmd)?.stage, 'preparing_runtime', reason: 'stage 不得回退');
    });

    test('logout 与 revoked 清空内存和持久态并取消超时 timer，他用户隔离，同用户重登/重配对可安全恢复', () async {
      final kv = MemoryKvBackend();
      final store = PaLocalStore(kv);
      await store.saveRelayUrl('https://relay-a.local');
      await store.saveToken('eqdv_user_a');

      final transport = FakePaTransportClient();
      final ctrl = PaController(
        store: store,
        transport: transport,
        commandTimeout: const Duration(milliseconds: 40),
      );
      addTearDown(ctrl.dispose);

      emitTwoProjectFleet(transport, nodeId: 'node-a');
      await Future<void>.delayed(const Duration(milliseconds: 10));
      await ctrl.selectProject('C:/work/projA');
      await ctrl.saveCurrentDraft('unsent draft A');
      await ctrl.dispatchPrompt('in flight A');
      await ctrl.saveCurrentDraft('second draft A');

      expect(ctrl.outbox.length, 1);
      expect(ctrl.currentDraftText, 'second draft A');

      // 1) logout 清理内存与活跃 KV，并取消 pending timer（等 60ms 不应触发超时错误通知）
      await ctrl.logout();
      expect(ctrl.isAuthenticated, isFalse);
      expect(ctrl.activeNodeId, '');
      expect(ctrl.outbox, isEmpty);
      expect(ctrl.currentDraftText, '');
      expect(store.token, '');
      expect(store.drafts, isEmpty);
      expect(store.loadOutbox(), isEmpty);
      await Future<void>.delayed(const Duration(milliseconds: 60));
      expect(ctrl.noticeText, '');

      // 2) 不同用户 B（连同一 relay 但节点为 node-b）登录后完全看不到 A 的数据且无可恢复提示
      await ctrl.connectManual(relayUrl: 'https://relay-a.local', token: 'eqdv_user_b');
      emitTwoProjectFleet(transport, nodeId: 'node-b');
      await Future<void>.delayed(const Duration(milliseconds: 10));
      expect(ctrl.hasRecoverableUnsent, isFalse);
      expect(ctrl.outbox, isEmpty);
      expect(ctrl.currentDraftText, '');

      // 3) 原用户 A 使用同 (relay, token) 登录，自动恢复未发草稿与队列；再测试 1008 revoked -> 新 token 重配对显式恢复
      await ctrl.connectManual(relayUrl: 'https://relay-a.local', token: 'eqdv_user_a');
      emitTwoProjectFleet(transport, nodeId: 'node-a');
      await Future<void>.delayed(const Duration(milliseconds: 10));
      expect(ctrl.outbox.length, 1);
      expect(ctrl.outbox.first.prompt, 'in flight A');
      await ctrl.selectProject('C:/work/projA');
      expect(ctrl.currentDraftText, 'second draft A');

      // 触发 1008 设备吊销 -> 退回未认证并清空活跃数据，同时归档未发内容
      transport.emitStatus(
        const PaTransportStatus(phase: PaConnectionPhase.closed, revoked: true, closeCode: 1008, error: 'revoked'),
      );
      await Future<void>.delayed(const Duration(milliseconds: 20));
      expect(ctrl.isAuthenticated, isFalse);
      expect(ctrl.outbox, isEmpty);

      // 以全新 token 重配对连上 node-a -> 提示可恢复且不自动混入
      await ctrl.connectManual(relayUrl: 'https://relay-a.local', token: 'eqdv_user_a_new_pair');
      emitTwoProjectFleet(transport, nodeId: 'node-a');
      await Future<void>.delayed(const Duration(milliseconds: 10));
      expect(ctrl.outbox, isEmpty);
      expect(ctrl.hasRecoverableUnsent, isTrue);
      expect(ctrl.recoverableUnsentCount, 2);

      await ctrl.restoreRecoverableUnsent();
      expect(ctrl.hasRecoverableUnsent, isFalse);
      expect(ctrl.outbox.length, 1);
      await ctrl.selectProject('C:/work/projA');
      expect(ctrl.currentDraftText, 'second draft A');

      // 自吊销当前设备触发登出
      await ctrl.revokeAuthorizedDevice(ctrl.deviceId);
      expect(ctrl.isAuthenticated, isFalse);
    });

    test('跨节点审批保留真实 nodeId 且迟到配对状态不覆盖已取消/已切账号状态', () async {
      final kv = MemoryKvBackend();
      final store = PaLocalStore(kv);
      await store.saveRelayUrl('https://relay.local');
      await store.saveToken('eqdv_multi_node');

      final transport = FakePaTransportClient();
      final ctrl = PaController(store: store, transport: transport);
      addTearDown(ctrl.dispose);

      transport.emitFrame({
        'type': 'fleet_state',
        'nodes': [
          {
            'nodeId': 'win-1',
            'name': '主机1',
            'platform': 'win32',
            'online': true,
            'projects': [],
            'pendingApprovals': [],
          },
          {
            'nodeId': 'win-2',
            'name': '主机2',
            'platform': 'win32',
            'online': true,
            'projects': [],
            'pendingApprovals': [
              {
                'id': 'app_on_node2',
                'sessionId': 'sess_on_node2',
                'toolName': 'shell',
                'risk': 'high',
                'summary': 'run command on node2',
              }
            ],
          },
        ],
        'offlineQueue': [],
      });
      await Future<void>.delayed(const Duration(milliseconds: 10));
      expect(ctrl.activeNodeId, 'win-1');
      expect(ctrl.currentApprovals.length, 1);
      expect(ctrl.currentApprovals.first.nodeId, 'win-2');

      ctrl.resolveApproval(
        nodeId: ctrl.currentApprovals.first.nodeId,
        sessionId: ctrl.currentApprovals.first.sessionId,
        approvalId: ctrl.currentApprovals.first.id,
        decision: 'approve',
      );
      final approvalFrame = transport.sentFrames.lastWhere((f) => f['type'] == 'approve_action');
      expect(approvalFrame['nodeId'], 'win-2');

      // 发起配对后立刻取消 -> 即使后续状态到来也不进入认证
      await ctrl.logout();
      await ctrl.claimPairing(pairCode: '123456');
      ctrl.cancelPendingPair();
      expect(ctrl.pendingPair, isNull);
      expect(ctrl.isAuthenticated, isFalse);
    });
  });

  group('#243-05 断线重连后 dispatch_status 状态核对与收敛', () {
    test('重连后对非终态 outbox（含非当前节点）按原 nodeId 对账；节点维持 online 不重复查；不重查 failed/unknown', () async {
      final kv = MemoryKvBackend();
      final store = PaLocalStore(kv);
      await store.saveRelayUrl('https://relay.local');
      await store.saveToken('eqdv_reconcile_multi');
      await store.saveLastNodeId('win-1');
      final now = DateTime.now().millisecondsSinceEpoch;
      await store.saveOutbox([
        PaOutboxItem(
          cmdId: 'cmd_q',
          nodeId: 'win-1',
          cwd: 'C:/work/projA',
          sessionId: '',
          sessionFile: '',
          prompt: 'q',
          permissionMode: 'default',
          userMsgId: 'u_q',
          createdAt: now - 6000,
          stage: 'queued',
        ),
        PaOutboxItem(
          cmdId: 'cmd_r',
          nodeId: 'win-1',
          cwd: 'C:/work/projA',
          sessionId: '',
          sessionFile: '',
          prompt: 'r',
          permissionMode: 'default',
          userMsgId: 'u_r',
          createdAt: now - 5000,
          stage: 'received',
        ),
        PaOutboxItem(
          cmdId: 'cmd_p',
          nodeId: 'win-2',
          cwd: 'D:/repo',
          sessionId: '',
          sessionFile: '',
          prompt: 'p',
          permissionMode: 'default',
          userMsgId: 'u_p',
          createdAt: now - 4000,
          stage: 'preparing_runtime',
        ),
        PaOutboxItem(
          cmdId: 'cmd_run',
          nodeId: 'win-2',
          cwd: 'D:/repo',
          sessionId: '',
          sessionFile: '',
          prompt: 'run',
          permissionMode: 'default',
          userMsgId: 'u_run',
          createdAt: now - 3000,
          stage: 'running',
        ),
        PaOutboxItem(
          cmdId: 'cmd_b',
          nodeId: 'win-1',
          cwd: 'C:/work/projA',
          sessionId: 'sess_b',
          sessionFile: '',
          prompt: 'b',
          permissionMode: 'default',
          userMsgId: 'u_b',
          createdAt: now - 2000,
          stage: 'bound',
        ),
        PaOutboxItem(
          cmdId: 'cmd_f',
          nodeId: 'win-1',
          cwd: 'C:/work/projA',
          sessionId: '',
          sessionFile: '',
          prompt: 'f',
          permissionMode: 'default',
          userMsgId: 'u_f',
          createdAt: now - 1000,
          stage: 'failed',
        ),
        PaOutboxItem(
          cmdId: 'cmd_u',
          nodeId: 'win-1',
          cwd: 'C:/work/projA',
          sessionId: '',
          sessionFile: '',
          prompt: 'u',
          permissionMode: 'default',
          userMsgId: 'u_u',
          createdAt: now,
          stage: 'unknown',
        ),
      ]);

      final transport = FakePaTransportClient();
      final ctrl = PaController(store: store, transport: transport);
      addTearDown(ctrl.dispose);

      Map<String, dynamic> twoOnlineNodesFleet() => {
            'type': 'fleet_state',
            'nodes': [
              {
                'nodeId': 'win-1',
                'name': '主机1',
                'platform': 'win32',
                'online': true,
                'projects': [
                  {'name': 'projA', 'path': 'C:/work/projA'},
                ],
              },
              {
                'nodeId': 'win-2',
                'name': '主机2',
                'platform': 'win32',
                'online': true,
                'projects': [
                  {'name': 'repo', 'path': 'D:/repo'},
                ],
              },
            ],
            'offlineQueue': [],
          };

      transport.emitFrame(twoOnlineNodesFleet());
      await pumpEventQueue();

      final checks = transport.sentFrames.where((f) => f['action'] == 'dispatch_status').toList();
      final byCmd = {for (final c in checks) c['payload']['cmdId']: c['nodeId']};
      expect(byCmd['cmd_q'], 'win-1');
      expect(byCmd['cmd_r'], 'win-1');
      expect(byCmd['cmd_p'], 'win-2');
      expect(byCmd['cmd_run'], 'win-2');
      expect(byCmd['cmd_b'], 'win-1');
      expect(byCmd.containsKey('cmd_f'), isFalse);
      expect(byCmd.containsKey('cmd_u'), isFalse);

      // 节点保持 online:true -> true 收到普通 fleet_state 心跳广播时不重复发送 dispatch_status
      transport.sentFrames.clear();
      transport.emitFrame(twoOnlineNodesFleet());
      await pumpEventQueue();
      expect(transport.sentFrames.where((f) => f['action'] == 'dispatch_status'), isEmpty);

      // 再次断线重连仍会发起新一轮 dispatch_status 对账
      transport.sentFrames.clear();
      transport.emitStatus(const PaTransportStatus(phase: PaConnectionPhase.closed));
      transport.emitStatus(const PaTransportStatus(phase: PaConnectionPhase.open));
      await pumpEventQueue();
      final checks2 = transport.sentFrames.where((f) => f['action'] == 'dispatch_status').toList();
      expect(checks2.length, 5);
    });

    test('ok:false 不覆写为 unknown；running 退避轮询直至 completed（含嵌套 result）绑定会话并拉取历史', () async {
      final kv = MemoryKvBackend();
      final store = PaLocalStore(kv);
      await store.saveRelayUrl('https://relay.local');
      await store.saveToken('eqdv_poll_complete');

      final transport = FakePaTransportClient();
      final ctrl = PaController(
        store: store,
        transport: transport,
        statusPollDelays: const [
          Duration(milliseconds: 15),
          Duration(milliseconds: 15),
        ],
      );
      addTearDown(ctrl.dispose);

      emitTwoProjectFleet(transport);
      await pumpEventQueue();
      await ctrl.dispatchPrompt('build feature X');

      final sentDispatch = transport.sentFrames.lastWhere((f) => f['action'] == 'dispatch_task');
      final promptCmdId = sentDispatch['cmdId'] as String;
      transport.emitFrame({
        'type': 'dispatch_ack',
        'cmdId': promptCmdId,
        'nodeId': 'win-1',
        'stage': 'received',
      });
      await pumpEventQueue();
      expect(ctrl.outbox.first.stage, 'received');

      // 断线再重连 -> 自动发 dispatch_status
      transport.sentFrames.clear();
      transport.emitStatus(const PaTransportStatus(phase: PaConnectionPhase.closed));
      transport.emitStatus(const PaTransportStatus(phase: PaConnectionPhase.open));
      await pumpEventQueue();

      final check1 = transport.sentFrames.lastWhere((f) => f['action'] == 'dispatch_status');
      // 模拟 RPC 临时失败 ok:false -> 必须保留 received，不能误标为 unknown
      transport.emitFrame({
        'type': 'cmd_result',
        'cmdId': check1['cmdId'],
        'action': 'dispatch_status',
        'nodeId': 'win-1',
        'ok': false,
        'error': 'gateway busy',
      });
      await pumpEventQueue();
      expect(ctrl.outbox.first.stage, 'received');

      // 再次重连后返回 running (已绑定 sessionId)
      transport.sentFrames.clear();
      transport.emitStatus(const PaTransportStatus(phase: PaConnectionPhase.closed));
      transport.emitStatus(const PaTransportStatus(phase: PaConnectionPhase.open));
      await pumpEventQueue();
      final check2 = transport.sentFrames.lastWhere((f) => f['action'] == 'dispatch_status');
      transport.emitFrame({
        'type': 'cmd_result',
        'cmdId': check2['cmdId'],
        'action': 'dispatch_status',
        'nodeId': 'win-1',
        'ok': true,
        'data': {
          'cmdId': promptCmdId,
          'status': 'running',
          'sessionId': 'sess_recovered',
          'cwd': 'C:/work/projA',
        },
      });
      await pumpEventQueue();
      expect(ctrl.outbox.first.stage, 'running');
      expect(ctrl.activeSessionId, 'sess_recovered');
      expect(ctrl.isActiveSessionRunning, isTrue);
      expect(
        transport.sentFrames.any(
          (f) => f['action'] == 'get_session_history' && f['payload']?['sessionId'] == 'sess_recovered',
        ),
        isTrue,
      );

      // 等待首次退避轮询发出第 3 次 dispatch_status -> 返回 completed (sessionFile/cwd 嵌套在 result)
      await Future<void>.delayed(const Duration(milliseconds: 30));
      final check3 = transport.sentFrames.lastWhere(
        (f) => f['action'] == 'dispatch_status' && f['cmdId'] != check2['cmdId'],
      );
      transport.sentFrames.clear();
      transport.emitFrame({
        'type': 'cmd_result',
        'cmdId': check3['cmdId'],
        'action': 'dispatch_status',
        'nodeId': 'win-1',
        'ok': true,
        'data': {
          'cmdId': promptCmdId,
          'status': 'completed',
          'sessionId': 'sess_recovered',
          'result': {
            'ok': true,
            'sessionId': 'sess_recovered',
            'sessionFile': '/tmp/recovered.jsonl',
            'cwd': 'C:/work/projA',
          },
        },
      });
      await pumpEventQueue();
      expect(ctrl.outbox, isEmpty);
      expect(ctrl.isActiveSessionRunning, isFalse);
      final histCmd = transport.sentFrames.lastWhere(
        (f) => f['action'] == 'get_session_history' && f['payload']?['sessionId'] == 'sess_recovered',
      );
      expect(histCmd['payload']?['sessionFile'], '/tmp/recovered.jsonl');
      transport.emitFrame({
        'type': 'cmd_result',
        'cmdId': histCmd['cmdId'],
        'action': 'get_session_history',
        'nodeId': 'win-1',
        'ok': true,
        'data': {
          'sessionId': 'sess_recovered',
          'cwd': 'C:/work/projA',
          'messages': [
            {'id': 'u_hist', 'role': 'user', 'text': 'build feature X', 'timestamp': 1000},
            {'id': 'a_hist', 'role': 'assistant', 'text': 'feature X done', 'timestamp': 1010},
          ],
          'total': 2,
        },
      });
      await pumpEventQueue();
      expect(ctrl.visibleMessages.any((m) => m.text == 'feature X done'), isTrue);
    });

    test('退避轮询有界收敛；offlineQueue/unknown/failed/离线节点/dropOfflineItem/agent_end 全路径正确', () async {
      final kv = MemoryKvBackend();
      final store = PaLocalStore(kv);
      await store.saveRelayUrl('https://relay.local');
      await store.saveToken('eqdv_reconcile_edge');

      final transport = FakePaTransportClient();
      final ctrl = PaController(
        store: store,
        transport: transport,
        statusPollDelays: const [
          Duration(milliseconds: 12),
          Duration(milliseconds: 12),
        ],
      );
      addTearDown(ctrl.dispose);

      // 1) 节点离线时重连不查 dispatch_status，节点上线 fleet_state 到来后立刻查，且退避次数严格受限 (1 初始 + 2 退避 = 3)
      await store.saveLastNodeId('win-1');
      emitTwoProjectFleet(transport);
      await pumpEventQueue();
      await ctrl.dispatchPrompt('bounded poll');
      final cmdBounded =
          transport.sentFrames.lastWhere((f) => f['action'] == 'dispatch_task')['cmdId'] as String;

      transport.emitFrame({
        'type': 'fleet_state',
        'nodes': [
          {
            'nodeId': 'win-1',
            'name': '主机1',
            'platform': 'win32',
            'online': false,
            'projects': [
              {'name': 'projA', 'path': 'C:/work/projA'},
            ],
          },
        ],
        'offlineQueue': [],
      });
      await pumpEventQueue();
      transport.sentFrames.clear();
      transport.emitStatus(const PaTransportStatus(phase: PaConnectionPhase.closed));
      transport.emitStatus(const PaTransportStatus(phase: PaConnectionPhase.open));
      await pumpEventQueue();
      expect(transport.sentFrames.where((f) => f['action'] == 'dispatch_status'), isEmpty);

      emitTwoProjectFleet(transport);
      await pumpEventQueue();
      final replied = <String>{};
      for (var i = 0; i < 4; i++) {
        for (final f in List<Map<String, dynamic>>.from(transport.sentFrames)) {
          final rpcId = f['cmdId']?.toString() ?? '';
          if (f['action'] == 'dispatch_status' &&
              f['payload']?['cmdId'] == cmdBounded &&
              replied.add(rpcId)) {
            transport.emitFrame({
              'type': 'cmd_result',
              'cmdId': rpcId,
              'action': 'dispatch_status',
              'nodeId': 'win-1',
              'ok': true,
              'data': {'cmdId': cmdBounded, 'status': 'received'},
            });
          }
        }
        await Future<void>.delayed(const Duration(milliseconds: 16));
      }
      await Future<void>.delayed(const Duration(milliseconds: 40));
      final boundedCount = transport.sentFrames
          .where((f) => f['action'] == 'dispatch_status' && f['payload']?['cmdId'] == cmdBounded)
          .length;
      expect(boundedCount, 3);

      // 2) unknown 若仍在对应节点的 offlineQueue 中则保持 queued；dropOfflineItem 同步清本地 outbox/draft
      ctrl.checkDispatchStatus(cmdBounded);
      final checkInQueue = transport.sentFrames.lastWhere((f) => f['action'] == 'dispatch_status');
      transport.emitFrame({
        'type': 'fleet_state',
        'nodes': [
          {
            'nodeId': 'win-1',
            'name': '主机1',
            'platform': 'win32',
            'online': true,
            'projects': [
              {'name': 'projA', 'path': 'C:/work/projA'},
            ],
          },
        ],
        'offlineQueue': [
          {
            'id': cmdBounded,
            'nodeId': 'win-1',
            'action': 'dispatch_task',
            'status': 'queued',
            'payload': {'prompt': 'bounded poll'},
            'queuedAt': '2026-01-01T00:00:00Z',
          }
        ],
      });
      await pumpEventQueue();
      transport.emitFrame({
        'type': 'cmd_result',
        'cmdId': checkInQueue['cmdId'],
        'action': 'dispatch_status',
        'nodeId': 'win-1',
        'ok': true,
        'data': {'cmdId': cmdBounded, 'status': 'unknown'},
      });
      await pumpEventQueue();
      expect(ctrl.findOutbox(cmdBounded)?.stage, 'queued');

      ctrl.dropOfflineItem(cmdBounded);
      expect(transport.sentFrames.any((f) => f['type'] == 'drop_offline_item' && f['id'] == cmdBounded), isTrue);
      expect(ctrl.findOutbox(cmdBounded), isNull);

      // 3) 不在 offlineQueue 的 unknown 转为状态不明、不自动重发、isActiveSessionRunning=false
      transport.sentFrames.clear();
      await ctrl.dispatchPrompt('lost turn');
      final cmdLost =
          transport.sentFrames.lastWhere((f) => f['action'] == 'dispatch_task')['cmdId'] as String;
      transport.sentFrames.clear();
      ctrl.checkDispatchStatus(cmdLost);
      final checkLost = transport.sentFrames.lastWhere((f) => f['action'] == 'dispatch_status');
      transport.emitFrame({
        'type': 'cmd_result',
        'cmdId': checkLost['cmdId'],
        'action': 'dispatch_status',
        'nodeId': 'win-1',
        'ok': true,
        'data': {'cmdId': cmdLost, 'status': 'unknown'},
      });
      await pumpEventQueue();
      expect(ctrl.findOutbox(cmdLost)?.stage, 'unknown');
      expect(ctrl.isActiveSessionRunning, isFalse);
      expect(ctrl.visibleMessages.any((m) => m.text.contains('状态不明') && m.retryCmdId == cmdLost), isTrue);
      expect(transport.sentFrames.where((f) => f['action'] == 'dispatch_task'), isEmpty);

      // 4) failed 携带 sessionId；重新核对转 running 会清理旧 retryCmdId 横幅，随后 agent_end 清理 outbox
      await ctrl.dispatchPrompt('fail turn');
      final cmdFail =
          transport.sentFrames.lastWhere((f) => f['action'] == 'dispatch_task')['cmdId'] as String;
      transport.emitFrame({
        'type': 'turn_bound',
        'cmdId': cmdFail,
        'nodeId': 'win-1',
        'sessionId': 'sess_fail',
        'cwd': 'C:/work/projA',
      });
      await pumpEventQueue();
      ctrl.checkDispatchStatus(cmdFail);
      final checkFail = transport.sentFrames.lastWhere((f) => f['action'] == 'dispatch_status');
      transport.emitFrame({
        'type': 'cmd_result',
        'cmdId': checkFail['cmdId'],
        'action': 'dispatch_status',
        'nodeId': 'win-1',
        'ok': true,
        'data': {'cmdId': cmdFail, 'status': 'failed', 'error': 'upstream error'},
      });
      await pumpEventQueue();
      expect(ctrl.findOutbox(cmdFail)?.stage, 'failed');
      expect(
        ctrl.visibleMessages.any((m) => m.text.contains('upstream error') && m.retryCmdId == cmdFail),
        isTrue,
      );

      ctrl.onNodeEvent(
        'win-1',
        PaStreamEvent.fromJson({'type': 'agent_end', 'sessionId': 'sess_fail'}),
      );
      expect(ctrl.findOutbox(cmdFail), isNotNull);

      ctrl.checkDispatchStatus(cmdFail);
      final checkRunAgain = transport.sentFrames.lastWhere((f) => f['action'] == 'dispatch_status');
      transport.emitFrame({
        'type': 'cmd_result',
        'cmdId': checkRunAgain['cmdId'],
        'action': 'dispatch_status',
        'nodeId': 'win-1',
        'ok': true,
        'data': {'cmdId': cmdFail, 'status': 'running', 'sessionId': 'sess_fail'},
      });
      await pumpEventQueue();
      expect(ctrl.findOutbox(cmdFail)?.stage, 'running');
      expect(ctrl.visibleMessages.any((m) => m.retryCmdId == cmdFail), isFalse);

      ctrl.onNodeEvent(
        'win-1',
        PaStreamEvent.fromJson({'type': 'agent_end', 'sessionId': 'sess_fail'}),
      );
      expect(ctrl.findOutbox(cmdFail), isNull);
    });

    testWidgets('ChatScreen 在 received 与 unknown 状态展示 核对 按钮与非报错提示及手动重试', (tester) async {
      tester.view.physicalSize = const Size(390, 820);
      tester.view.devicePixelRatio = 1.0;
      addTearDown(tester.view.reset);

      final kv = MemoryKvBackend();
      final store = PaLocalStore(kv);
      await store.saveRelayUrl('https://relay.local');
      await store.saveToken('eqdv_widget_05');

      final transport = FakePaTransportClient();
      final ctrl = PaController(store: store, transport: transport);
      addTearDown(ctrl.dispose);

      emitTwoProjectFleet(transport);
      await tester.pump();

      await tester.pumpWidget(EquaxisMobileApp(controller: ctrl));
      await tester.pump();

      await tester.enterText(find.byKey(const Key('chat_prompt_input')), 'check status ui');
      await tester.tap(find.byKey(const Key('chat_send_btn')));
      await tester.pump(const Duration(milliseconds: 50));

      final sent = transport.sentFrames.lastWhere((f) => f['action'] == 'dispatch_task');
      final cmdId = sent['cmdId'] as String;
      transport.emitFrame({
        'type': 'dispatch_ack',
        'cmdId': cmdId,
        'nodeId': 'win-1',
        'stage': 'received',
      });
      await tester.pump();

      expect(find.text('电脑已接收'), findsAtLeastNWidgets(1));
      expect(find.text('核对'), findsOneWidget);

      await tester.tap(find.text('核对'));
      await tester.pump();

      final checkFrame = transport.sentFrames.lastWhere(
        (f) => f['action'] == 'dispatch_status' && f['payload']?['cmdId'] == cmdId,
      );
      transport.emitFrame({
        'type': 'cmd_result',
        'cmdId': checkFrame['cmdId'],
        'action': 'dispatch_status',
        'nodeId': 'win-1',
        'ok': true,
        'data': {'cmdId': cmdId, 'status': 'unknown'},
      });
      await tester.pump();

      expect(find.text('状态不明'), findsOneWidget);
      expect(find.textContaining('[派单失败]'), findsNothing);
      expect(find.text('重试'), findsOneWidget);
    });
  });

  group('#243-08 凭据恢复、损坏降级与 30 条待发队列容量边界防护', () {
    test('SharedPreferences 实装凭据迁移、损坏键值类型/JSON 降级且不丢失有效凭据', () async {
      final now = DateTime.now().millisecondsSinceEpoch;
      SharedPreferences.setMockInitialValues({
        'eq.pa.relay': '  wss://relay-legacy.example.com/  ',
        'eq.pa.token': '  eqdv_persist_1  ',
        'eq.pa.devId': 'and_keep_dev_1',
        'eq.pa.node': 'win-1',
        'eq.pa.theme': 42,
        'eq.pa.projByNode': '{broken-json',
        'eq.pa.sessionByNode': '[1, 2, 3]',
        'eq.pa.drafts': jsonEncode({
          '': 'ignore empty key',
          'win-1:c:/bad:__new__': {'nested': 1},
          'win-1:c:/ok:__new__': 'keep draft',
        }),
        'eq.pa.outbox': jsonEncode([
          'corrupt_element',
          123,
          {'cmdId': ''},
          {
            'cmdId': 'ob_keep',
            'nodeId': 'win-1',
            'cwd': 'C:/ok',
            'sessionId': '',
            'sessionFile': '',
            'prompt': 'recover me',
            'permissionMode': 'default',
            'userMsgId': 'u_keep',
            'stage': 'queued',
            'createdAt': now,
          },
          {
            'cmdId': 'ob_keep',
            'nodeId': 'win-1',
            'cwd': 'C:/ok',
            'sessionId': '',
            'sessionFile': '',
            'prompt': 'duplicate cmdId ignored',
            'permissionMode': 'default',
            'userMsgId': 'u_dup',
            'stage': 'queued',
            'createdAt': now,
          },
        ]),
        'eq.pa.tailCache': '{corrupt_tail',
        'eq.pa.unsentArchive': '{corrupt_archive',
      });

      final store = await PaLocalStore.createFromPrefs();
      final transport = FakePaTransportClient();
      final ctrl = PaController(store: store, transport: transport);
      addTearDown(ctrl.dispose);

      expect(ctrl.isAuthenticated, isTrue);
      expect(ctrl.token, 'eqdv_persist_1');
      expect(ctrl.relayUrl, 'https://relay-legacy.example.com');
      expect(ctrl.deviceId, 'and_keep_dev_1');
      expect(ctrl.activeNodeId, 'win-1');
      expect(ctrl.themeMode, EquaxisThemeMode.obsidian);
      expect(store.projByNode, isEmpty);
      expect(store.sessionByNode, isEmpty);
      expect(store.drafts, {'win-1:c:/ok:__new__': 'keep draft'});
      expect(ctrl.outbox.length, 1);
      expect(ctrl.outbox.first.cmdId, 'ob_keep');
      expect(ctrl.outbox.first.prompt, 'recover me');

      // 损坏的 relayUrl 不得阻断或抹除有效 token；写入 token 失败时拒绝进入假登录态
      final kv = ThrowingStorageKvBackend();
      await kv.setString('eq.pa.relay', 'not a valid url');
      await kv.setString('eq.pa.token', 'eqdv_survive');
      await kv.setString('eq.pa.devId', 'and_survive');
      final storeCorruptRelay = PaLocalStore(kv);
      final transport2 = FakePaTransportClient();
      final ctrl2 = PaController(store: storeCorruptRelay, transport: transport2);
      addTearDown(ctrl2.dispose);

      expect(ctrl2.isAuthenticated, isTrue);
      expect(ctrl2.token, 'eqdv_survive');
      expect(ctrl2.deviceId, 'and_survive');
      expect(ctrl2.relayUrl, kDefaultPaRelayUrl);

      kv.failOnTokenWrite = true;
      await ctrl2.connectManual(relayUrl: 'https://relay.local', token: 'eqdv_new_fail');
      expect(ctrl2.isAuthenticated, isFalse);
      expect(ctrl2.authError, isNotEmpty);
    });

    test('local_store.saveOutbox 30 条边界非破坏性持久化，拒绝第 31 条而不静默淘汰最老条目', () async {
      final store = PaLocalStore(MemoryKvBackend());
      final now = DateTime.now().millisecondsSinceEpoch;
      List<PaOutboxItem> makeItems(int count) => List.generate(
            count,
            (i) => PaOutboxItem(
              cmdId: 'cmd_${i + 1}',
              nodeId: 'win-1',
              cwd: 'C:/work/projA',
              sessionId: '',
              sessionFile: '',
              prompt: 'prompt ${i + 1}',
              permissionMode: 'default',
              userMsgId: 'u_${i + 1}',
              stage: 'queued',
              createdAt: now + i,
            ),
          );

      final items30 = makeItems(PaLocalStore.maxOutboxItems);
      expect(await store.saveOutbox(items30), isTrue);
      final loaded30 = store.loadOutbox();
      expect(loaded30.length, PaLocalStore.maxOutboxItems);
      expect(loaded30.first.cmdId, 'cmd_1');
      expect(loaded30.last.cmdId, 'cmd_30');

      final items31 = makeItems(PaLocalStore.maxOutboxItems + 1);
      expect(await store.saveOutbox(items31), isFalse);
      final loadedAfterReject = store.loadOutbox();
      expect(loadedAfterReject.length, PaLocalStore.maxOutboxItems);
      expect(loadedAfterReject.first.cmdId, 'cmd_1');
      expect(loadedAfterReject.last.cmdId, 'cmd_30');
    });

    test('30 条 outbox + 凭据跨进程重启恢复，第 31 条在 dispatchPrompt 被拒绝且保留草稿，删除 1 条后可继续发送', () async {
      SharedPreferences.setMockInitialValues({});
      final store1 = await PaLocalStore.createFromPrefs();
      final transport1 = FakePaTransportClient();
      final ctrl1 = PaController(store: store1, transport: transport1);

      await ctrl1.connectManual(relayUrl: 'https://relay.local', token: 'eqdv_restart_30');
      emitTwoProjectFleet(transport1);
      await pumpEventQueue();
      await ctrl1.selectProject('C:/work/projA');

      for (var i = 1; i <= PaLocalStore.maxOutboxItems; i++) {
        final ok = await ctrl1.dispatchPrompt('task ${i.toString().padLeft(2, '0')}');
        expect(ok, isTrue, reason: '第 $i 条应成功入队');
      }
      await ctrl1.saveCurrentDraft('draft 31 must survive');
      final savedDevId = ctrl1.deviceId;
      ctrl1.dispose();

      // 模拟进程中断后重启：重新构建 store 与 PaController
      final store2 = await PaLocalStore.createFromPrefs();
      final transport2 = FakePaTransportClient();
      final ctrl2 = PaController(store: store2, transport: transport2);
      addTearDown(ctrl2.dispose);

      expect(ctrl2.isAuthenticated, isTrue);
      expect(ctrl2.relayUrl, 'https://relay.local');
      expect(ctrl2.token, 'eqdv_restart_30');
      expect(ctrl2.deviceId, savedDevId);
      expect(ctrl2.activeNodeId, 'win-1');
      expect(ctrl2.currentCwd, 'C:/work/projA');
      expect(ctrl2.outbox.length, PaLocalStore.maxOutboxItems);
      expect(ctrl2.outbox.first.prompt, 'task 01');
      expect(ctrl2.outbox.last.prompt, 'task 30');
      expect(ctrl2.isOutboxFull, isTrue);
      expect(ctrl2.currentDraftText, 'draft 31 must survive');

      emitTwoProjectFleet(transport2);
      await pumpEventQueue();
      transport2.sentFrames.clear();

      // 尝试派发第 31 条 -> 拒绝、不淘汰 task 01、保留草稿、显示引导提示
      final ok31 = await ctrl2.dispatchPrompt('draft 31 must survive');
      expect(ok31, isFalse);
      expect(ctrl2.outbox.length, PaLocalStore.maxOutboxItems);
      expect(ctrl2.outbox.first.prompt, 'task 01');
      expect(store2.loadOutbox().length, PaLocalStore.maxOutboxItems);
      expect(store2.loadOutbox().first.prompt, 'task 01');
      expect(ctrl2.currentDraftText, 'draft 31 must survive');
      expect(ctrl2.noticeIsError, isTrue);
      expect(ctrl2.noticeText, contains('30'));
      expect(transport2.sentFrames.where((f) => f['action'] == 'dispatch_task'), isEmpty);

      // 在无预存草稿的项目 B 直接触发第 31 条派单 -> 同样拒绝且落盘保留用户输入为草稿
      await ctrl2.selectProject('C:/work/projB');
      expect(await ctrl2.dispatchPrompt('unsaved 31st prompt'), isFalse);
      expect(ctrl2.currentDraftText, 'unsaved 31st prompt');
      expect(store2.drafts[ctrl2.currentDraftContextKey], 'unsaved 31st prompt');

      // 切回项目 A 并删除最老 1 条后，可继续发送第 31 条
      await ctrl2.selectProject('C:/work/projA');
      ctrl2.dropOfflineItem(ctrl2.outbox.first.cmdId);
      expect(ctrl2.outbox.length, PaLocalStore.maxOutboxItems - 1);
      expect(ctrl2.isOutboxFull, isFalse);

      expect(await ctrl2.dispatchPrompt('draft 31 must survive'), isTrue);
      expect(ctrl2.outbox.length, PaLocalStore.maxOutboxItems);
      expect(ctrl2.outbox.last.prompt, 'draft 31 must survive');
      expect(ctrl2.currentDraftText, '');
    });

    test('saveOutbox 返回 false 与抛出异常时安全回滚、不崩溃、保留草稿并提示错误', () async {
      // 1) 存储后端写入抛异常
      final kv = ThrowingStorageKvBackend();
      final store1 = PaLocalStore(kv);
      await store1.saveRelayUrl('https://relay.local');
      await store1.saveToken('eqdv_kv_throw');
      final transport1 = FakePaTransportClient();
      final ctrl1 = PaController(store: store1, transport: transport1);
      addTearDown(ctrl1.dispose);

      emitTwoProjectFleet(transport1);
      await pumpEventQueue();
      await ctrl1.saveCurrentDraft('kv throw draft');

      kv.throwOnOutboxWrite = true;
      expect(await ctrl1.dispatchPrompt('kv throw draft'), isFalse);
      expect(ctrl1.outbox, isEmpty);
      expect(ctrl1.currentDraftText, 'kv throw draft');
      expect(ctrl1.noticeIsError, isTrue);
      expect(ctrl1.noticeText, isNotEmpty);

      // 2) store.saveOutbox 直接抛异常（含 retry / drop 后台持久化也不应触发未捕获异常）
      final store2 = ThrowingSaveOutboxStore(MemoryKvBackend());
      await store2.saveRelayUrl('https://relay.local');
      await store2.saveToken('eqdv_store_throw');
      final transport2 = FakePaTransportClient();
      final ctrl2 = PaController(store: store2, transport: transport2);
      addTearDown(ctrl2.dispose);

      emitTwoProjectFleet(transport2);
      await pumpEventQueue();
      await ctrl2.saveCurrentDraft('store throw draft');

      store2.shouldThrowOnSaveOutbox = true;
      expect(await ctrl2.dispatchPrompt('store throw draft'), isFalse);
      expect(ctrl2.outbox, isEmpty);
      expect(ctrl2.currentDraftText, 'store throw draft');
      expect(ctrl2.noticeIsError, isTrue);
      expect(ctrl2.noticeText, isNotEmpty);

      store2.shouldThrowOnSaveOutbox = false;
      expect(await ctrl2.dispatchPrompt('seed item'), isTrue);
      final seededId = ctrl2.outbox.first.cmdId;
      store2.shouldThrowOnSaveOutbox = true;
      ctrl2.retryOutboxCommand(seededId);
      ctrl2.dropOfflineItem(seededId);
      await pumpEventQueue();
      expect(ctrl2.outbox, isEmpty);
    });

    testWidgets('ChatScreen 达 30 条待发上限发送被拒时保留输入框文字、持久化草稿、显示错误提示并可在抽屉清理', (tester) async {
      tester.view.physicalSize = const Size(390, 820);
      tester.view.devicePixelRatio = 1.0;
      addTearDown(tester.view.reset);

      final kv = MemoryKvBackend();
      final store = PaLocalStore(kv);
      await store.saveRelayUrl('https://relay.local');
      await store.saveToken('eqdv_widget_08');
      await store.saveLastNodeId('win-1');

      final now = DateTime.now().millisecondsSinceEpoch;
      await store.saveOutbox(
        List.generate(
          PaLocalStore.maxOutboxItems,
          (i) => PaOutboxItem(
            cmdId: 'ob_${i + 1}',
            nodeId: 'win-1',
            cwd: 'C:/work/projA',
            sessionId: '',
            sessionFile: '',
            prompt: 'item ${(i + 1).toString().padLeft(2, '0')}',
            permissionMode: 'default',
            userMsgId: 'u_${i + 1}',
            stage: 'queued',
            createdAt: now + i,
          ),
        ),
      );

      final transport = FakePaTransportClient();
      final ctrl = PaController(store: store, transport: transport);
      addTearDown(ctrl.dispose);

      emitTwoProjectFleet(transport);
      await tester.pump();

      await tester.pumpWidget(EquaxisMobileApp(controller: ctrl));
      await tester.pump();

      await tester.enterText(find.byKey(const Key('chat_prompt_input')), 'ui 31st prompt');
      await tester.tap(find.byKey(const Key('chat_send_btn')));
      await tester.pump();

      final field = tester.widget<TextField>(find.byKey(const Key('chat_prompt_input')));
      expect(field.controller?.text, 'ui 31st prompt');
      expect(ctrl.currentDraftText, 'ui 31st prompt');
      expect(store.drafts[ctrl.currentDraftContextKey], 'ui 31st prompt');
      expect(ctrl.outbox.length, PaLocalStore.maxOutboxItems);
      expect(ctrl.outbox.first.prompt, 'item 01');
      expect(find.byKey(const Key('chat_notice_banner')), findsOneWidget);
      expect(find.textContaining('30'), findsAtLeastNWidgets(1));

      await tester.tap(find.byTooltip('Open navigation menu'));
      await tester.pumpAndSettle();
      expect(find.text('本地待发队列 (30/30)'), findsOneWidget);
    });

    test('已绑定会话的失败 outbox 在 tailCache 损坏后重启仍可显示与重试；restoreRecoverableUnsent 严守 30 条上限不丢失溢出项', () async {
      final kv = MemoryKvBackend();
      final now = DateTime.now().millisecondsSinceEpoch;
      await kv.setString('eq.pa.relay', 'https://relay.local');
      await kv.setString('eq.pa.token', 'eqdv_bound_restore');
      await kv.setString('eq.pa.node', 'win-1');
      await kv.setString('eq.pa.projByNode', jsonEncode({'win-1': 'C:/work/projA'}));
      await kv.setString('eq.pa.sessionByNode', jsonEncode({'win-1': 'sess_exist'}));
      await kv.setString('eq.pa.tailCache', '{broken_tail_cache');
      await kv.setString(
        'eq.pa.outbox',
        jsonEncode([
          PaOutboxItem(
            cmdId: 'ob_bound_fail',
            nodeId: 'win-1',
            cwd: 'C:/work/projA',
            sessionId: 'sess_exist',
            sessionFile: '',
            prompt: 'retry inside existing session',
            permissionMode: 'default',
            userMsgId: 'u_bound_fail',
            stage: 'failed',
            error: 'socket closed',
            createdAt: now,
          ).toJson(),
        ]),
      );

      final store = PaLocalStore(kv);
      final transport = FakePaTransportClient();
      final ctrl = PaController(store: store, transport: transport);
      addTearDown(ctrl.dispose);

      expect(ctrl.activeSessionId, 'sess_exist');
      expect(ctrl.visibleMessages.any((m) => m.role == 'user' && m.text == 'retry inside existing session'), isTrue);
      expect(ctrl.visibleMessages.any((m) => m.retryCmdId == 'ob_bound_fail' && m.text.contains('socket closed')), isTrue);

      // 归档 5 条，当前重配对后再新增 27 条 -> 恢复时仅合并 3 条填满 30，剩余 2 条保留待恢复而非丢弃
      for (var i = 1; i <= 4; i++) {
        await ctrl.dispatchPrompt('extra $i');
      }
      expect(ctrl.outbox.length, 5);
      // 触发 1008 撤销归档当前 5 条
      transport.emitStatus(
        const PaTransportStatus(phase: PaConnectionPhase.closed, revoked: true, closeCode: 1008, error: 'revoked'),
      );
      await pumpEventQueue();
      expect(ctrl.isAuthenticated, isFalse);

      // 新 token 重配对后先发送 27 条
      await ctrl.connectManual(relayUrl: 'https://relay.local', token: 'eqdv_repaired_cap');
      emitTwoProjectFleet(transport, nodeId: 'win-1');
      await pumpEventQueue();
      await ctrl.selectProject('C:/work/projA');
      for (var i = 1; i <= 27; i++) {
        expect(await ctrl.dispatchPrompt('new $i'), isTrue);
      }
      expect(ctrl.outbox.length, 27);
      expect(ctrl.hasRecoverableUnsent, isTrue);
      expect(ctrl.recoverableUnsentCount, 5);

      await ctrl.restoreRecoverableUnsent();
      expect(ctrl.outbox.length, PaLocalStore.maxOutboxItems);
      expect(ctrl.noticeIsError, isTrue);
      expect(ctrl.hasRecoverableUnsent, isTrue);
      expect(ctrl.recoverableUnsentCount, 2);

      // 删除 2 条后再恢复剩余 2 条
      ctrl.dropOfflineItem(ctrl.outbox.first.cmdId);
      ctrl.dropOfflineItem(ctrl.outbox.first.cmdId);
      expect(ctrl.outbox.length, 28);
      await ctrl.restoreRecoverableUnsent();
      expect(ctrl.outbox.length, PaLocalStore.maxOutboxItems);
      expect(ctrl.hasRecoverableUnsent, isFalse);
    });
  });

  group('P1 移动端防回归：bypass 下拉、审批全路径解锁与配对防双击', () {
    testWidgets('ChatScreen 支持 bypass 权限模式不崩溃，且对未知模式安全归一化为 default', (tester) async {
      tester.view.physicalSize = const Size(412, 915);
      tester.view.devicePixelRatio = 1.0;
      addTearDown(tester.view.reset);

      final store = PaLocalStore(MemoryKvBackend());
      await store.saveRelayUrl('https://relay.local');
      await store.saveToken('eqdv_bypass_ui');

      final transport = FakePaTransportClient();
      final ctrl = PaController(store: store, transport: transport);
      addTearDown(ctrl.dispose);

      emitTwoProjectFleet(transport);
      await tester.pump();

      await tester.pumpWidget(EquaxisMobileApp(controller: ctrl));
      await tester.pump();

      // 切换到返回 permissionMode: 'bypass' 的远端历史会话 -> 不得抛出 DropdownButton AssertionError
      await ctrl.selectSession(
        const PaSessionSummary(
          sessionId: 'sess_bypass',
          sessionFile: 'sess_bypass.jsonl',
          cwd: 'C:/work/projA',
          title: 'Bypass 会话',
          preview: '',
          updatedAt: '2026-12-20T00:00:00Z',
          isRunning: false,
          status: 'idle',
          pendingApprovalCount: 0,
        ),
      );
      final histReq1 = transport.sentFrames.lastWhere((f) => f['action'] == 'get_session_history');
      transport.emitFrame({
        'type': 'cmd_result',
        'cmdId': histReq1['cmdId'],
        'nodeId': 'win-1',
        'action': 'get_session_history',
        'ok': true,
        'data': {
          'sessionId': 'sess_bypass',
          'cwd': 'C:/work/projA',
          'permissionMode': 'bypass',
          'messages': [],
          'total': 0,
        },
      });
      await tester.pump();
      expect(tester.takeException(), isNull);
      expect(ctrl.permissionMode, 'bypass');

      final dropdown = tester.widget<DropdownButton<String>>(
        find.byKey(const Key('chat_permission_mode_dropdown')),
      );
      expect(dropdown.value, 'bypass');
      expect(find.text('沙箱直通'), findsAtLeastNWidgets(1));

      // 服务端下发未知模式时安全归一化为 default，渲染不崩溃
      await ctrl.selectSession(
        const PaSessionSummary(
          sessionId: 'sess_unknown_mode',
          sessionFile: 'sess_unknown_mode.jsonl',
          cwd: 'C:/work/projA',
          title: '未知模式会话',
          preview: '',
          updatedAt: '2026-12-20T00:00:00Z',
          isRunning: false,
          status: 'idle',
          pendingApprovalCount: 0,
        ),
      );
      final histReq2 = transport.sentFrames.lastWhere((f) => f['action'] == 'get_session_history');
      transport.emitFrame({
        'type': 'cmd_result',
        'cmdId': histReq2['cmdId'],
        'nodeId': 'win-1',
        'action': 'get_session_history',
        'ok': true,
        'data': {
          'sessionId': 'sess_unknown_mode',
          'cwd': 'C:/work/projA',
          'permissionMode': 'future_unrecognized_mode',
          'messages': [],
          'total': 0,
        },
      });
      await tester.pump();
      expect(tester.takeException(), isNull);
      expect(ctrl.permissionMode, 'default');
    });

    test('resolveApproval 透传 cmdId，并在失败/断连/sendFrame 失败/超时四条路径均立即释放 _busyApprovalIds', () async {
      final store = PaLocalStore(MemoryKvBackend());
      await store.saveRelayUrl('https://relay.local');
      await store.saveToken('eqdv_approval_unlock');

      final transport = FakePaTransportClient();
      final ctrl = PaController(
        store: store,
        transport: transport,
        commandTimeout: const Duration(milliseconds: 35),
      );
      addTearDown(ctrl.dispose);

      transport.emitFrame({
        'type': 'fleet_state',
        'nodes': [
          {
            'nodeId': 'win-1',
            'name': '主机1',
            'platform': 'win32',
            'online': true,
            'projects': [],
            'pendingApprovals': [
              {
                'id': 'apr_fail',
                'sessionId': 's1',
                'toolName': 'shell',
                'risk': 'high',
                'summary': 'cmd fail',
              },
              {
                'id': 'apr_timeout',
                'sessionId': 's1',
                'toolName': 'shell',
                'risk': 'high',
                'summary': 'cmd timeout',
              },
              {
                'id': 'apr_disc',
                'sessionId': 's1',
                'toolName': 'shell',
                'risk': 'high',
                'summary': 'cmd disconnect',
              },
              {
                'id': 'apr_ok',
                'sessionId': 's1',
                'toolName': 'shell',
                'risk': 'low',
                'summary': 'cmd ok',
              },
            ],
          },
        ],
        'offlineQueue': [],
      });
      await pumpEventQueue();

      // 1) cmd_result ok: false -> 立刻释放 busy 并展示错误提示
      ctrl.resolveApproval(nodeId: 'win-1', sessionId: 's1', approvalId: 'apr_fail', decision: 'approve');
      expect(ctrl.isApprovalBusy('apr_fail'), isTrue);
      final frameFail = transport.sentFrames.lastWhere((f) => f['type'] == 'approve_action');
      expect(frameFail['cmdId'], isA<String>());
      expect((frameFail['cmdId'] as String).isNotEmpty, isTrue);

      transport.emitFrame({
        'type': 'cmd_result',
        'cmdId': frameFail['cmdId'],
        'nodeId': 'win-1',
        'action': 'resolve_approval',
        'ok': false,
        'error': 'HMAC expired',
      });
      await pumpEventQueue();
      expect(ctrl.isApprovalBusy('apr_fail'), isFalse);
      expect(ctrl.noticeIsError, isTrue);
      expect(ctrl.noticeText, contains('HMAC expired'));

      // 2) 超时无响应 -> commandTimeout 自动释放 busy 并提示超时
      ctrl.resolveApproval(nodeId: 'win-1', sessionId: 's1', approvalId: 'apr_timeout', decision: 'approve');
      expect(ctrl.isApprovalBusy('apr_timeout'), isTrue);
      await Future<void>.delayed(const Duration(milliseconds: 65));
      expect(ctrl.isApprovalBusy('apr_timeout'), isFalse);
      expect(ctrl.noticeIsError, isTrue);
      expect(ctrl.noticeText, contains('超时'));

      // 3) 审批在途断连 -> _clearPendingRemoteQueriesOnDisconnect 同步释放 busy
      ctrl.resolveApproval(nodeId: 'win-1', sessionId: 's1', approvalId: 'apr_disc', decision: 'reject');
      expect(ctrl.isApprovalBusy('apr_disc'), isTrue);
      transport.emitStatus(const PaTransportStatus(phase: PaConnectionPhase.closed, error: 'drop'));
      await pumpEventQueue();
      expect(ctrl.isApprovalBusy('apr_disc'), isFalse);

      // 4) 断连态调用 resolveApproval（sendFrame 返回 false）-> 立即释放 busy 且提示错误
      ctrl.resolveApproval(nodeId: 'win-1', sessionId: 's1', approvalId: 'apr_ok', decision: 'approve');
      expect(ctrl.isApprovalBusy('apr_ok'), isFalse);
      expect(ctrl.noticeIsError, isTrue);

      // 5) 恢复连接后成功审批 -> 精确按 cmdId 释放并移出列表
      transport.emitStatus(const PaTransportStatus(phase: PaConnectionPhase.open));
      await pumpEventQueue();
      ctrl.resolveApproval(nodeId: 'win-1', sessionId: 's1', approvalId: 'apr_ok', decision: 'approve');
      expect(ctrl.isApprovalBusy('apr_ok'), isTrue);
      final frameOk = transport.sentFrames.lastWhere((f) => f['type'] == 'approve_action');
      transport.emitFrame({
        'type': 'cmd_result',
        'cmdId': frameOk['cmdId'],
        'nodeId': 'win-1',
        'action': 'resolve_approval',
        'ok': true,
        'data': {'ok': true},
      });
      await pumpEventQueue();
      expect(ctrl.isApprovalBusy('apr_ok'), isFalse);
      expect(ctrl.currentApprovals.any((a) => a.id == 'apr_ok'), isFalse);
    });

    testWidgets('PairingScreen 提交中禁用按钮防止双击作废一次性配对码', (tester) async {
      tester.view.physicalSize = const Size(412, 915);
      tester.view.devicePixelRatio = 1.0;
      addTearDown(tester.view.reset);

      final store = PaLocalStore(MemoryKvBackend());
      final transport = _SlowClaimTransport();
      final ctrl = PaController(store: store, transport: transport);
      addTearDown(ctrl.dispose);

      await tester.pumpWidget(EquaxisMobileApp(controller: ctrl));
      await tester.pump();

      await tester.enterText(find.byKey(const Key('pair_code_input')), '654321');
      await tester.pump();

      // 连续点击两次提交按钮
      await tester.tap(find.byKey(const Key('pair_submit_btn')));
      await tester.pump();
      expect(find.text('正在配对…'), findsOneWidget);
      final btnWhileSubmitting = tester.widget<FilledButton>(find.byKey(const Key('pair_submit_btn')));
      expect(btnWhileSubmitting.onPressed, isNull);

      await tester.tap(find.byKey(const Key('pair_submit_btn')), warnIfMissed: false);
      await tester.pump();
      expect(transport.claimCalls, 1, reason: '提交中再次点击不得重复调用 claimPair');

      transport.claimCompleter.complete((
        pairId: 'pr_once',
        verifyCode: '8899',
        expiresAt: '2099-01-01T00:00:00Z',
      ));
      await tester.pump();
      await tester.pump();
      expect(find.byKey(const Key('pair_verify_code')), findsOneWidget);
      expect(find.text('8899'), findsOneWidget);
      ctrl.cancelPendingPair();
      await tester.pump();
    });

    test('Wave 2 回归：project/model 去重、willRetry、resume_session 游标与 navGen、离线 flush 绑定、目录/Diff 断连错误及 consumed/403 停轮询', () async {
      // 1) PaNodeInfo.fromJson 按 path 去重 projects
      final nodeInfo = PaNodeInfo.fromJson({
        'nodeId': 'n1',
        'name': 'N1',
        'online': true,
        'projects': [
          {'name': 'First', 'path': '/repo'},
          {'name': 'Dup', 'path': '/repo'},
          {'name': 'Second', 'path': '/repo2'},
        ],
      });
      expect(nodeInfo.projects.map((p) => p.name).toList(), ['First', 'Second']);

      // 2) Controller 回归
      final store = PaLocalStore(MemoryKvBackend());
      final transport = FakePaTransportClient();
      final ctrl = PaController(store: store, transport: transport);
      addTearDown(ctrl.dispose);

      await ctrl.connectManual(relayUrl: 'https://relay.example.com', token: 'tok_w2');
      transport.emitStatus(const PaTransportStatus(phase: PaConnectionPhase.open));
      transport.emitFrame({
        'type': 'fleet_state',
        'nodes': [
          {
            'nodeId': 'win-1',
            'name': 'Win',
            'platform': 'win32',
            'online': true,
            'projects': [
              {'name': 'App', 'path': '/app'},
            ],
            'sessions': [],
            'pendingApprovals': [],
          },
        ],
        'offlineQueue': [],
      });
      await pumpEventQueue();

      // get_models 去重
      final modelsCmd = transport.sentFrames.lastWhere((f) => f['action'] == 'get_models');
      transport.emitFrame({
        'type': 'cmd_result',
        'cmdId': modelsCmd['cmdId'],
        'nodeId': 'win-1',
        'action': 'get_models',
        'ok': true,
        'data': {
          'models': [
            {'provider': 'anthropic', 'id': 'claude', 'name': 'Claude A', 'configured': true},
            {'provider': 'anthropic', 'id': 'claude', 'name': 'Claude Dup', 'configured': true},
            {'provider': 'openai', 'id': 'gpt', 'name': 'GPT', 'configured': true},
          ],
        },
      });
      await pumpEventQueue();
      expect(ctrl.currentModels.length, 2);
      expect(ctrl.currentModels.first.name, 'Claude A');

      // 离线 flush dispatch_task (req == null && activeSessionId.isEmpty) 绑定活跃会话
      transport.emitFrame({
        'type': 'cmd_result',
        'cmdId': 'offline_flushed_1',
        'nodeId': 'win-1',
        'action': 'dispatch_task',
        'ok': true,
        'data': {'sessionId': 's-flushed', 'cwd': '/app'},
      });
      await pumpEventQueue();
      expect(ctrl.activeSessionId, 's-flushed');

      // agent_end willRetry == true 不得清除 streaming 与 isRunning
      ctrl.onNodeEvent('win-1', PaStreamEvent.fromJson({'type': 'status', 'sessionId': 's-flushed', 'isRunning': true}));
      ctrl.onNodeEvent('win-1', PaStreamEvent.fromJson({'type': 'text_delta', 'sessionId': 's-flushed', 'messageId': 'm1', 'streamId': 'st-old', 'seq': 5, 'delta': 'hi'}));
      ctrl.onNodeEvent('win-1', PaStreamEvent.fromJson({'type': 'agent_end', 'sessionId': 's-flushed', 'willRetry': true}));
      expect(ctrl.activeThread?.isRunning, isTrue);
      expect(ctrl.activeThread?.messages.last.streaming, isTrue);

      // resume_session: 空 sessionId 回退到 req.sessionId/activeSessionId，并在 snapshotRequired 时同步游标
      transport.emitFrame({
        'type': 'cmd_result',
        'cmdId': 'unknown_resume_1',
        'nodeId': 'win-1',
        'action': 'resume_session',
        'ok': true,
        'data': {
          'sessionId': '',
          'snapshotRequired': true,
          'streamId': 'st-new',
          'lastSeq': 2,
          'events': [],
        },
      });
      await pumpEventQueue();
      expect(ctrl.activeThread?.streamId, 'st-new');
      expect(ctrl.activeThread?.lastSeq, 2);
      expect(transport.sentFrames.last['action'], 'get_session_history');

      // loadFiles 切换未缓存目录先清空 _filesOverview；断连时表面错误
      ctrl.loadFiles(dirPath: '');
      final listRoot = transport.sentFrames.lastWhere((f) => f['action'] == 'list_files');
      transport.emitFrame({
        'type': 'cmd_result',
        'cmdId': listRoot['cmdId'],
        'nodeId': 'win-1',
        'action': 'list_files',
        'ok': true,
        'data': {
          'ok': true,
          'root': '/app',
          'dirPath': '',
          'nodes': [
            {'name': 'a.dart', 'relPath': 'a.dart', 'kind': 'file', 'size': 10},
          ],
        },
      });
      await pumpEventQueue();
      expect(ctrl.filesOverview.nodes.length, 1);

      ctrl.loadFiles(dirPath: 'sub');
      expect(ctrl.filesOverview.dirPath, 'sub');
      expect(ctrl.filesOverview.nodes, isEmpty);

      // 断连时即便已有 diff files 也必须提示错误
      ctrl.loadDiff();
      final diffCmd = transport.sentFrames.lastWhere((f) => f['action'] == 'get_diff');
      transport.emitFrame({
        'type': 'cmd_result',
        'cmdId': diffCmd['cmdId'],
        'nodeId': 'win-1',
        'action': 'get_diff',
        'ok': true,
        'data': {
          'ok': true,
          'cwd': '/app',
          'branch': 'main',
          'files': [
            {'path': 'a.dart', 'status': 'modified', 'added': 1, 'removed': 0},
          ],
        },
      });
      await pumpEventQueue();
      ctrl.loadDiff();
      transport.emitStatus(const PaTransportStatus(phase: PaConnectionPhase.closed, error: 'net down'));
      await pumpEventQueue();
      expect(ctrl.diffOverview.ok, isFalse);
      expect(ctrl.diffOverview.error, contains('连接已断开'));
    });

    test('DefaultPaTransportClient 非 JSON 错误体回退 HTTP 状态码报错且 _startPairPoll 在 consumed/403 停轮询', () async {
      var httpCalls = 0;
      final mockHttp = MockClient((req) async {
        httpCalls += 1;
        if (req.url.path == '/api/devices') {
          return http.Response('<html>502 Bad Gateway</html>', 502);
        }
        if (req.url.path == '/api/pair/claim') {
          return http.Response(
            jsonEncode({'ok': true, 'pairId': 'pr_403', 'verifyCode': '9999', 'claimSecret': 'cs_1', 'expiresAt': '2099-01-01T00:00:00Z'}),
            200,
          );
        }
        return http.Response(jsonEncode({'ok': false, 'error': 'invalid_claim_secret'}), 403);
      });
      final realTransport = DefaultPaTransportClient(httpClient: mockHttp);
      await expectLater(
        () => realTransport.listDevices(relayUrl: 'https://relay.example.com', token: 'tok'),
        throwsA(isA<StateError>().having((e) => e.message, 'message', 'HTTP 502')),
      );
      expect(httpCalls, 1);

      final store403 = PaLocalStore(MemoryKvBackend());
      final ctrl403 = PaController(store: store403, transport: realTransport);
      addTearDown(ctrl403.dispose);
      await ctrl403.claimPairing(relayOverride: 'https://relay.example.com', pairCode: '112233');
      await Future<void>.delayed(const Duration(milliseconds: 1750));
      expect(ctrl403.pendingPair, isNull);
      expect(ctrl403.authError, contains('凭证校验失败'));
      expect(httpCalls, 3);

      final store = PaLocalStore(MemoryKvBackend());
      final fakeClient = _ConsumedPairTransport();
      final ctrl = PaController(store: store, transport: fakeClient);
      addTearDown(ctrl.dispose);

      await ctrl.claimPairing(relayOverride: 'https://relay.example.com', pairCode: '112233');
      expect(ctrl.pendingPair, isNotNull);
      await Future<void>.delayed(const Duration(milliseconds: 1750));
      expect(ctrl.pendingPair, isNull);
      expect(ctrl.authError, contains('已被使用'));
      expect(fakeClient.pollCalls, 1);
    });

    testWidgets('ChatScreen: blocked 审批禁用允许按钮，ask_user 提供跳过与空输入拦截，模型下拉去重', (tester) async {
      tester.view.physicalSize = const Size(412, 915);
      tester.view.devicePixelRatio = 1.0;
      addTearDown(tester.view.reset);

      final store = PaLocalStore(MemoryKvBackend());
      final transport = FakePaTransportClient();
      final ctrl = PaController(store: store, transport: transport);
      addTearDown(ctrl.dispose);

      await ctrl.connectManual(relayUrl: 'https://relay.example.com', token: 'tok_ui');
      transport.emitStatus(const PaTransportStatus(phase: PaConnectionPhase.open));
      transport.emitFrame({
        'type': 'fleet_state',
        'nodes': [
          {
            'nodeId': 'win-1',
            'name': 'Win',
            'platform': 'win32',
            'online': true,
            'projects': [{'name': 'App', 'path': '/app'}],
            'sessions': [],
            'pendingApprovals': [
              {
                'id': 'apr_blocked',
                'sessionId': 's1',
                'toolName': 'bash',
                'risk': 'blocked',
                'summary': 'rm -rf /',
              },
              {
                'id': 'apr_ask',
                'sessionId': 's1',
                'toolName': 'ask_user',
                'interactionKind': 'ask_user',
                'risk': 'low',
                'reason': '请输入名称',
                'options': [],
              },
            ],
          },
        ],
        'offlineQueue': [],
      });

      await tester.pumpWidget(EquaxisMobileApp(controller: ctrl));
      await tester.pumpAndSettle();

      // blocked 审批不允许点击「允许一次」
      final allowBtn = tester.widget<FilledButton>(find.widgetWithText(FilledButton, '允许一次'));
      expect(allowBtn.onPressed, isNull);

      // ask_user 空输入时「提交」按钮禁用，且「跳过」发送 deny
      final submitBtn = tester.widget<FilledButton>(find.widgetWithText(FilledButton, '提交'));
      expect(submitBtn.onPressed, isNull);

      await tester.tap(find.widgetWithText(TextButton, '跳过'));
      await tester.pump();
      final denyFrame = transport.sentFrames.lastWhere((f) => f['type'] == 'approve_action');
      expect(denyFrame['approvalId'], 'apr_ask');
      expect(denyFrame['decision'], 'deny');
    });
  });
}

class _ConsumedPairTransport extends FakePaTransportClient {
  int pollCalls = 0;

  @override
  Future<({String pairId, String verifyCode, String expiresAt})> claimPair({
    required String relayUrl,
    required String deviceId,
    required String deviceName,
    String? pairId,
    String? pairCode,
  }) async {
    return (pairId: 'pr_consumed', verifyCode: '4321', expiresAt: '2099-01-01T00:00:00Z');
  }

  @override
  Future<({String status, String? deviceToken, String? deviceId})> readPairStatus({
    required String relayUrl,
    required String pairId,
    required String deviceId,
  }) async {
    pollCalls += 1;
    return (status: 'consumed', deviceToken: null, deviceId: deviceId);
  }
}
