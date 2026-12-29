import 'package:material_ui/material_ui.dart';
import 'platform/pa_platform_bridge.dart';
import 'state/pa_controller.dart';
import 'state/pa_personal_store.dart';
import 'storage/local_store.dart';
import 'theme/equaxis_theme.dart';
import 'transport/pa_transport.dart';
import 'ui/pa_home_shell.dart';
import 'ui/pairing_screen.dart';

Future<void> main() async {
  WidgetsFlutterBinding.ensureInitialized();
  final store = await PaLocalStore.createFromPrefs();
  final transport = DefaultPaTransportClient();
  final controller = PaController(store: store, transport: transport);
  final platformBridge = MethodChannelPaPlatformBridge();
  final personalStore = PaPersonalStore(
    kv: store.kv,
    platform: platformBridge,
    controller: controller,
  );
  runApp(
    EquaxisMobileApp(
      controller: controller,
      platformBridge: platformBridge,
      personalStore: personalStore,
    ),
  );
}

class EquaxisMobileApp extends StatefulWidget {
  const EquaxisMobileApp({
    super.key,
    required this.controller,
    this.platformBridge,
    this.personalStore,
  });

  final PaController controller;
  final PaPlatformBridge? platformBridge;
  final PaPersonalStore? personalStore;

  @override
  State<EquaxisMobileApp> createState() => _EquaxisMobileAppState();
}

class _EquaxisMobileAppState extends State<EquaxisMobileApp> with WidgetsBindingObserver {
  late final PaPlatformBridge _platformBridge;
  late final bool _ownsPlatformBridge;
  late final PaPersonalStore _personalStore;
  late final bool _ownsPersonalStore;

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    _ownsPlatformBridge = widget.platformBridge == null;
    _platformBridge = widget.platformBridge ?? NoopPaPlatformBridge();
    _ownsPersonalStore = widget.personalStore == null;
    _personalStore = widget.personalStore ??
        PaPersonalStore(
          kv: widget.controller.store.kv,
          platform: _platformBridge,
          controller: widget.controller,
        );
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    if (state == AppLifecycleState.resumed) {
      widget.controller.setAppForeground(true);
    } else if (state == AppLifecycleState.paused ||
        state == AppLifecycleState.inactive ||
        state == AppLifecycleState.hidden) {
      widget.controller.setAppForeground(false);
    }
  }

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    if (_ownsPersonalStore) {
      _personalStore.dispose();
    }
    if (_ownsPlatformBridge) {
      _platformBridge.dispose();
    }
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    return AnimatedBuilder(
      animation: widget.controller,
      builder: (context, _) {
        final mode = widget.controller.themeMode;
        return MaterialApp(
          title: 'Equaxis PA',
          debugShowCheckedModeBanner: false,
          theme: buildEquaxisTheme(mode),
          home: widget.controller.isAuthenticated
              ? PaHomeShell(
                  controller: widget.controller,
                  personalStore: _personalStore,
                  platformBridge: _platformBridge,
                )
              : PairingScreen(controller: widget.controller),
        );
      },
    );
  }
}
