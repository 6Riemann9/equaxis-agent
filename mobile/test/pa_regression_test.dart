import 'dart:async';
import 'package:equaxis_mobile/main.dart';
import 'package:equaxis_mobile/models/pa_protocol.dart';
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
}
