import 'dart:async';
import 'dart:convert';
import 'package:equaxis_mobile/main.dart';
import 'package:equaxis_mobile/platform/pa_platform_bridge.dart';
import 'package:equaxis_mobile/state/pa_controller.dart';
import 'package:equaxis_mobile/state/pa_personal_store.dart';
import 'package:equaxis_mobile/storage/local_store.dart';
import 'package:equaxis_mobile/transport/pa_transport.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'pa_protocol_and_controller_test.dart';

class FakePaPlatformBridge implements PaPlatformBridge {
  final _shareCtrl = StreamController<PaSharedPayload>.broadcast();
  final List<({String id, String title, String body, int triggerAtMs})> scheduledAlarms = [];
  final List<String> cancelledAlarms = [];
  final List<({String deepLink, String webUrl})> launchedHandoffs = [];
  bool nextAlarmExact = true;
  PaSharedPayload? initialShare;
  PaVoiceInputResult nextVoiceResult = const PaVoiceInputResult(
    ok: true,
    transcript: '明天上午十点准备季度周会纪要',
  );

  void emitShare(PaSharedPayload payload) => _shareCtrl.add(payload);

  @override
  Stream<PaSharedPayload> get sharedPayloads => _shareCtrl.stream;

  @override
  Future<PaAlarmResult> scheduleAlarm({
    required String id,
    required String title,
    required String body,
    required int triggerAtMs,
  }) async {
    scheduledAlarms.add((id: id, title: title, body: body, triggerAtMs: triggerAtMs));
    return PaAlarmResult(ok: true, exact: nextAlarmExact);
  }

  @override
  Future<bool> cancelAlarm(String id) async {
    cancelledAlarms.add(id);
    return true;
  }

  @override
  Future<PaSharedPayload?> takeInitialShare() async {
    final res = initialShare;
    initialShare = null;
    return res;
  }

  @override
  Future<PaVoiceInputResult> requestVoiceTranscript({String? prompt}) async => nextVoiceResult;

  @override
  Future<Map<String, dynamic>?> encryptPersonalEnvelope({
    required Map<String, dynamic> payload,
    required String keyB64,
    required String keyId,
    required int rev,
  }) async {
    return {
      'version': 1,
      'alg': 'AES-256-GCM',
      'keyId': keyId,
      'ivB64': base64Encode(List<int>.filled(12, 1)),
      'tagB64': base64Encode(List<int>.filled(16, 2)),
      'ciphertextB64': base64Encode(utf8.encode(jsonEncode(payload))),
      'rev': rev,
      'updatedAt': DateTime.now().toUtc().toIso8601String(),
    };
  }

  @override
  Future<Map<String, dynamic>?> decryptPersonalEnvelope({
    required Map<String, dynamic> envelope,
    required String keyB64,
  }) async {
    final ct = envelope['ciphertextB64']?.toString() ?? '';
    if (ct.isEmpty) return null;
    final raw = utf8.decode(base64Decode(ct));
    final decoded = jsonDecode(raw);
    if (decoded is Map) {
      return decoded.map((k, v) => MapEntry(k.toString(), v));
    }
    return null;
  }

  @override
  Future<({bool ok, String launched, String? error})> launchAppHandoff({
    required String deepLink,
    String webUrl = '',
  }) async {
    launchedHandoffs.add((deepLink: deepLink, webUrl: webUrl));
    return (
      ok: deepLink.startsWith('imeituan://') || deepLink.startsWith('amapuri://') || deepLink.startsWith('https://'),
      launched: 'app',
      error: null
    );
  }

  @override
  void dispose() {
    unawaited(_shareCtrl.close());
  }
}

void main() {
  test('PaPersonalStore 本地闹钟挂载/推迟/取消、重启恢复与严格拒绝高危离线审批', () async {
    final kv = MemoryKvBackend();
    final bridge = FakePaPlatformBridge();
    final store = PaPersonalStore(kv: kv, platform: bridge);
    addTearDown(() {
      store.dispose();
      bridge.dispose();
    });

    // 1. 高危操作严格禁止进入离线队列
    for (final forbidden in const ['resolve_approval', 'approve_action', 'send_email', 'run_shell']) {
      final res = await store.enqueueOfflineOp(
        opType: forbidden,
        payload: {'approvalId': 'ap_1', 'decision': 'approve'},
      );
      expect(res.ok, isFalse, reason: '$forbidden 绝不能允许离线排队');
      expect(res.error, contains('禁止离线排队'));
    }
    expect(store.offlineOps, isEmpty);

    // 2. 新增待办与本地提醒 -> 自动挂载本机闹钟
    final todo = await store.addTodo('整理下周客户演示大纲');
    expect(todo, isNotNull);
    final fireAt = DateTime.now().add(const Duration(minutes: 20));
    final rem = await store.addReminder(title: '喝水休息', fireAt: fireAt);
    expect(rem, isNotNull);
    expect(rem!.alarmScheduled, isTrue);
    expect(rem.alarmExact, isTrue);
    expect(bridge.scheduledAlarms.length, 1);
    expect(bridge.scheduledAlarms.first.id, rem.id);

    // 3. 推迟 15 分钟 -> 重新挂载更晚的本机闹钟
    await store.snoozeReminder(rem.id);
    expect(bridge.scheduledAlarms.length, 2);
    expect(
      bridge.scheduledAlarms.last.triggerAtMs,
      greaterThan(bridge.scheduledAlarms.first.triggerAtMs),
    );

    // 4. 确认提醒 -> 取消本机闹钟
    await store.ackReminder(rem.id);
    expect(bridge.cancelledAlarms, contains(rem.id));
    expect(store.reminders.first.status, 'acked');
    expect(store.reminders.first.alarmScheduled, isFalse);

    // 5. 模拟冷启动重建 Store，同时在 KV 中混入伪造的高危离线项 -> 正常待办恢复且伪造项被清除
    final rawOutbox = jsonDecode(kv.getString('eq.pa.personal.outbox.v1')!) as List;
    rawOutbox.add({
      'opId': 'op_forged',
      'opType': 'resolve_approval',
      'payload': {'approvalId': 'ap_999'},
      'createdAt': DateTime.now().toUtc().toIso8601String(),
    });
    await kv.setString('eq.pa.personal.outbox.v1', jsonEncode(rawOutbox));

    final restored = PaPersonalStore(kv: kv, platform: bridge);
    addTearDown(restored.dispose);
    expect(restored.todos.length, 1);
    expect(restored.todos.first.title, '整理下周客户演示大纲');
    expect(restored.offlineOps.any((op) => op.opType == 'resolve_approval'), isFalse);
  });

  test('PaPersonalStore 通过独立 personal_sync_* 通道完成加密同步、闹钟同步与 Ack 清理', () async {
    final kv = MemoryKvBackend();
    final localStore = PaLocalStore(kv);
    await localStore.saveRelayUrl('https://relay.local');
    await localStore.saveToken('eqdv_sync_test');

    final transport = FakePaTransportClient();
    final controller = PaController(store: localStore, transport: transport);
    final bridge = FakePaPlatformBridge();
    final personalStore = PaPersonalStore(kv: kv, platform: bridge, controller: controller);
    addTearDown(() {
      personalStore.dispose();
      controller.dispose();
      bridge.dispose();
    });

    // 先离线创建一条待办
    await personalStore.addTodo('离线手机速记');
    expect(personalStore.offlineOps.length, 1);

    // 配置 32 字节同步密钥并连上 WSS
    final keyB64 = base64Encode(List<int>.generate(32, (i) => i + 1));
    final keyOk = await personalStore.configureSyncKey(keyB64: keyB64, keyId: 'pk_mobile01');
    expect(keyOk, isTrue);

    transport.emitStatus(const PaTransportStatus(phase: PaConnectionPhase.open));
    await Future<void>.delayed(Duration.zero);

    // 必须发送 canonical Relay 帧 personal_snapshot_fetch 与 personal_offline_enqueue
    expect(
      transport.sentFrames.any((f) => f['type'] == 'personal_snapshot_fetch'),
      isTrue,
    );
    final opFrame = transport.sentFrames.firstWhere(
      (f) => f['type'] == 'personal_offline_enqueue',
    );
    final opBody = opFrame['op'] as Map<String, dynamic>;
    expect(opBody['opType'], 'todo_create');
    expect(opBody['envelope'], isA<Map>());

    // 收到 Relay 入队 ack 后保留离线项直到主节点落盘返回 personal_offline_settled
    transport.emitFrame({
      'type': 'personal_offline_ack_client',
      'opId': opBody['opId'],
      'ok': true,
    });
    await Future<void>.delayed(Duration.zero);
    expect(personalStore.offlineOps.length, 1);

    transport.emitFrame({
      'type': 'personal_offline_settled',
      'opIds': [opBody['opId']],
      'remaining': 0,
    });
    await Future<void>.delayed(Duration.zero);
    expect(personalStore.offlineOps, isEmpty);

    // 收到主节点推送的 personal_snapshot_update 后更新缓存并自动为未来提醒挂载本地闹钟
    final futureFire = DateTime.now().add(const Duration(hours: 2)).toUtc().toIso8601String();
    final snapshotPayload = {
      'todos': [
        {
          'id': 'todo_host_1',
          'title': '来自主节点的待办',
          'status': 'open',
          'updatedAt': DateTime.now().toUtc().toIso8601String(),
        }
      ],
      'reminders': [
        {
          'id': 'rem_host_1',
          'title': '主节点同步的晚间复盘',
          'fireAt': futureFire,
          'status': 'scheduled',
        }
      ],
      'inbox': [
        {
          'id': 'inb_host_1',
          'title': '早间简报',
          'body': '今日 3 个待办与 1 封重要邮件',
          'source': 'digest',
          'status': 'unread',
          'createdAt': DateTime.now().toUtc().toIso8601String(),
        }
      ],
    };
    final env = await bridge.encryptPersonalEnvelope(
      payload: snapshotPayload,
      keyB64: keyB64,
      keyId: 'pk_mobile01',
      rev: 5,
    );
    transport.emitFrame({
      'type': 'personal_snapshot_update',
      'primaryNodeId': 'node-primary-pc',
      'envelope': env,
    });
    await Future<void>.delayed(const Duration(milliseconds: 20));

    expect(personalStore.primaryOnline, isTrue);
    expect(personalStore.rev, 5);
    expect(personalStore.todos.single.title, '来自主节点的待办');
    expect(personalStore.inbox.single.title, '早间简报');
    expect(bridge.scheduledAlarms.any((a) => a.id == 'rem_host_1'), isTrue);
  });

  testWidgets('PaHomeShell 360px 三栏切换、Share Intent 捕获直达对话草稿与语音速记', (tester) async {
    tester.view.physicalSize = const Size(360, 760);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.reset);

    final kv = MemoryKvBackend();
    final localStore = PaLocalStore(kv);
    await localStore.saveRelayUrl('https://relay.local');
    await localStore.saveToken('eqdv_pa_shell');

    final transport = FakePaTransportClient();
    final ctrl = PaController(store: localStore, transport: transport);
    final bridge = FakePaPlatformBridge();
    final personalStore = PaPersonalStore(kv: kv, platform: bridge, controller: ctrl);
    addTearDown(() {
      personalStore.dispose();
      ctrl.dispose();
      bridge.dispose();
    });

    transport.emitFrame({
      'type': 'fleet_state',
      'nodes': [
        {
          'nodeId': 'win-home',
          'name': '主力台式机',
          'platform': 'win32',
          'online': true,
          'projects': [
            {'name': 'equaxis', 'path': 'C:/equaxis'}
          ],
        },
      ],
      'offlineQueue': [],
    });

    await tester.pumpWidget(
      EquaxisMobileApp(
        controller: ctrl,
        platformBridge: bridge,
        personalStore: personalStore,
      ),
    );
    await tester.pumpAndSettle();

    // 默认首页为对话 Tab，底部三栏可见
    expect(find.byKey(const Key('pa_bottom_nav')), findsOneWidget);
    expect(find.text('主力台式机'), findsOneWidget);

    // 触发系统 Share Intent -> 顶部横幅弹出并入收件箱，点「发往对话」注入草稿
    bridge.emitShare(
      const PaSharedPayload(
        kind: 'share',
        mimeType: 'text/plain',
        subject: '重要参考链接',
        text: 'https://example.com/pa-spec',
      ),
    );
    await tester.pumpAndSettle();
    expect(find.byKey(const Key('pa_share_to_chat_btn')), findsOneWidget);
    await tester.tap(find.byKey(const Key('pa_share_to_chat_btn')));
    await tester.pumpAndSettle();
    expect(ctrl.currentDraftText, contains('https://example.com/pa-spec'));

    // 切换到收件箱 Tab -> 验证语音速记 + 加待办 + 加 15 分后本地提醒
    await tester.tap(find.byKey(const Key('pa_nav_inbox')));
    await tester.pumpAndSettle();
    expect(find.byKey(const Key('pa_inbox_status_banner')), findsOneWidget);

    await tester.tap(find.byKey(const Key('pa_inbox_voice_btn')));
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const Key('pa_inbox_add_todo_btn')));
    await tester.pumpAndSettle();
    expect(personalStore.todos.any((t) => t.title.contains('季度周会纪要')), isTrue);

    await tester.enterText(find.byKey(const Key('pa_inbox_quick_input')), '记得取快递');
    await tester.tap(find.byKey(const Key('pa_inbox_add_rem_btn')));
    await tester.pumpAndSettle();
    expect(bridge.scheduledAlarms.any((a) => a.title == '记得取快递'), isTrue);

    // 切换到工作区 Tab -> 展示节点与 Files / Diff 入口
    await tester.tap(find.byKey(const Key('pa_nav_workspace')));
    await tester.pumpAndSettle();
    expect(find.byKey(const Key('pa_ws_open_files_btn')), findsOneWidget);
    expect(find.byKey(const Key('pa_ws_open_diff_btn')), findsOneWidget);
  });

  testWidgets('M35-4 手机端收件箱渲染消费级 App Handoff 按钮、拉起原生白名单协议并展示精确闹钟权限引导', (tester) async {
    tester.view.physicalSize = const Size(390, 844);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.reset);

    final kv = MemoryKvBackend();
    final localStore = PaLocalStore(kv);
    await localStore.saveRelayUrl('https://relay.local');
    await localStore.saveToken('eqdv_handoff_ui');

    final transport = FakePaTransportClient();
    final ctrl = PaController(store: localStore, transport: transport);
    final bridge = FakePaPlatformBridge()..nextAlarmExact = false;
    final personalStore = PaPersonalStore(kv: kv, platform: bridge, controller: ctrl);
    addTearDown(() {
      personalStore.dispose();
      ctrl.dispose();
      bridge.dispose();
    });

    await personalStore.addReminder(
      title: '提醒点外卖',
      fireAt: DateTime.now().add(const Duration(minutes: 30)),
    );
    await personalStore.addLocalNote(
      '美团搜索附近咖啡',
      body: '已为你准备好安全唤起链接：imeituan://www.meituan.com/search?q=coffee',
    );

    await tester.pumpWidget(
      EquaxisMobileApp(
        controller: ctrl,
        platformBridge: bridge,
        personalStore: personalStore,
      ),
    );
    await tester.pumpAndSettle();

    await tester.tap(find.byKey(const Key('pa_nav_inbox')));
    await tester.pumpAndSettle();

    // 展示 Android 非精确闹钟降级提示
    expect(find.byKey(const Key('pa_inbox_exact_alarm_hint')), findsOneWidget);

    // 点击美团 Handoff 按钮真实触发 PaPlatformBridge.launchAppHandoff
    final handoffBtn = find.byKey(const Key('pa_inbox_handoff_imeituan'));
    expect(handoffBtn, findsOneWidget);
    await tester.ensureVisible(handoffBtn);
    await tester.tap(handoffBtn);
    await tester.pumpAndSettle();

    expect(bridge.launchedHandoffs.length, 1);
    expect(bridge.launchedHandoffs.first.deepLink, contains('imeituan://www.meituan.com/search'));
  });
}
