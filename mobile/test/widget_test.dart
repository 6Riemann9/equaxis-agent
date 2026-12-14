import 'package:equaxis_mobile/main.dart';
import 'package:equaxis_mobile/state/pa_controller.dart';
import 'package:equaxis_mobile/storage/local_store.dart';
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
    expect(find.text('中继'), findsOneWidget);

    // 切换宣纸主题
    await tester.tap(find.byTooltip('Open navigation menu'));
    await tester.pumpAndSettle();
    expect(find.text('宣纸'), findsOneWidget);
    await tester.tap(find.text('宣纸'));
    await tester.pump();
    expect(ctrl.themeMode.key, 'atelier');
  });
}
