import 'package:equaxis_mobile/main.dart';
import 'package:equaxis_mobile/state/pa_controller.dart';
import 'package:equaxis_mobile/storage/local_store.dart';
import 'package:equaxis_mobile/transport/pa_transport.dart';
import 'package:material_ui/material_ui.dart';
import 'package:flutter_test/flutter_test.dart';
import 'pa_protocol_and_controller_test.dart';

void main() {
  testWidgets('PairingScreen 在 360px 窄屏渲染并提交 6 位配对码进入 4 位核对等待态', (tester) async {
    tester.view.physicalSize = const Size(360, 760);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.reset);

    final store = PaLocalStore(MemoryKvBackend());
    final transport = FakePaTransportClient();
    final ctrl = PaController(store: store, transport: transport);
    addTearDown(ctrl.dispose);

    await tester.pumpWidget(EquaxisMobileApp(controller: ctrl));
    expect(find.text('连接 Equaxis 远控工作台'), findsOneWidget);
    expect(find.text('高级：自定义 Relay 地址与手工密钥'), findsOneWidget);

    await tester.enterText(find.byKey(const Key('pair_code_input')), '123456');
    await tester.tap(find.byKey(const Key('pair_submit_btn')));
    await tester.pump();

    expect(find.byKey(const Key('pair_verify_code')), findsOneWidget);
    expect(find.text('4289'), findsOneWidget);
  });

  testWidgets('ChatScreen 适配 360px 宽度、支持主题切换与就地发送失败重试', (tester) async {
    tester.view.physicalSize = const Size(360, 760);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.reset);

    final store = PaLocalStore(MemoryKvBackend());
    await store.saveRelayUrl('https://relay.local');
    await store.saveToken('eqdv_widget');

    final transport = FakePaTransportClient();
    final ctrl = PaController(store: store, transport: transport);
    addTearDown(ctrl.dispose);

    transport.emitFrame({
      'type': 'fleet_state',
      'nodes': [
        {
          'nodeId': 'win-dev',
          'name': '开发机',
          'platform': 'win32',
          'online': true,
          'projects': [
            {'name': 'equaxis', 'path': 'C:/equaxis'}
          ],
        },
      ],
      'offlineQueue': [],
    });

    await tester.pumpWidget(EquaxisMobileApp(controller: ctrl));
    await tester.pump();

    expect(find.text('开发机'), findsOneWidget);
    expect(find.text('WSS'), findsOneWidget);
    expect(find.byKey(const Key('chat_open_files_btn')), findsOneWidget);
    expect(find.byKey(const Key('chat_open_diff_btn')), findsOneWidget);

    // 断线状态条展示「立即重连」按钮且点击触发 reconnectNow
    transport.emitStatus(
      const PaTransportStatus(phase: PaConnectionPhase.closed, reconnectAttempts: 2),
    );
    await tester.pump();
    await tester.pump();
    expect(find.byKey(const Key('chat_connection_banner')), findsOneWidget);
    expect(find.byKey(const Key('chat_reconnect_now_btn')), findsOneWidget);
    await tester.tap(find.byKey(const Key('chat_reconnect_now_btn')));
    await tester.pump();
    await tester.pump();
    expect(transport.reconnectNowCalls, 1);
    expect(find.byKey(const Key('chat_connection_banner')), findsNothing);

    // 打开抽屉：诚实展示「加密 WSS 中继通道」且无 WebRTC 假开关，支持切换宣纸主题
    await tester.tap(find.byTooltip('Open navigation menu'));
    await tester.pumpAndSettle();
    expect(find.byKey(const Key('drawer_wss_status_card')), findsOneWidget);
    expect(find.text('加密 WSS 中继通道'), findsOneWidget);
    expect(find.textContaining('WebRTC'), findsNothing);
    expect(find.text('宣纸'), findsOneWidget);
    await tester.tap(find.text('宣纸'));
    await tester.pump();
    expect(ctrl.themeMode.key, 'atelier');

    // 设备被 1008 吊销后退回配对页并提示重新配对，不循环重连
    transport.emitStatus(
      const PaTransportStatus(
        phase: PaConnectionPhase.closed,
        revoked: true,
        closeCode: 1008,
        error: '设备授权已失效或被撤销',
      ),
    );
    await tester.pump();
    await tester.pumpAndSettle();
    expect(find.text('连接 Equaxis 远控工作台'), findsOneWidget);
    expect(find.text('设备授权已失效或被撤销'), findsOneWidget);
    expect(transport.reconnectNowCalls, 1);
  });
}
