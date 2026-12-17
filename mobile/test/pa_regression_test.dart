import 'dart:async';
import 'package:equaxis_mobile/main.dart';
import 'package:equaxis_mobile/state/pa_controller.dart';
import 'package:equaxis_mobile/storage/local_store.dart';
import 'package:equaxis_mobile/transport/pa_transport.dart';
import 'package:material_ui/material_ui.dart';
import 'package:flutter_test/flutter_test.dart';
import 'pa_protocol_and_controller_test.dart';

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
}
