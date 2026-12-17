import 'dart:async';
import 'package:equaxis_mobile/main.dart';
import 'package:equaxis_mobile/state/pa_controller.dart';
import 'package:equaxis_mobile/storage/local_store.dart';
import 'package:equaxis_mobile/transport/pa_transport.dart';
import 'package:material_ui/material_ui.dart';
import 'package:flutter_test/flutter_test.dart';
import 'pa_protocol_and_controller_test.dart';

class DelayedKvBackend implements PaKvBackend {
  final Map<String, String> data = {};
  final List<({String value, Completer<bool> completer})> pendingOutboxWrites = [];

  @override
  String? getString(String key) => data[key];

  @override
  Future<bool> setString(String key, String value) async {
    if (key == 'eq.pa.outbox' && pendingOutboxWrites.isNotEmpty) {
      data[key] = value;
      return true;
    }
    data[key] = value;
    return true;
  }

  @override
  Future<bool> remove(String key) async {
    data.remove(key);
    return true;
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
}
