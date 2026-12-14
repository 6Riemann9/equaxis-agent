import 'package:material_ui/material_ui.dart';
import 'state/pa_controller.dart';
import 'storage/local_store.dart';
import 'theme/equaxis_theme.dart';
import 'transport/pa_transport.dart';
import 'ui/chat_screen.dart';
import 'ui/pairing_screen.dart';

Future<void> main() async {
  WidgetsFlutterBinding.ensureInitialized();
  final store = await PaLocalStore.createFromPrefs();
  final transport = DefaultPaTransportClient();
  final controller = PaController(store: store, transport: transport);
  runApp(EquaxisMobileApp(controller: controller));
}

class EquaxisMobileApp extends StatefulWidget {
  const EquaxisMobileApp({super.key, required this.controller});
  final PaController controller;

  @override
  State<EquaxisMobileApp> createState() => _EquaxisMobileAppState();
}

class _EquaxisMobileAppState extends State<EquaxisMobileApp> with WidgetsBindingObserver {
  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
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
              ? ChatScreen(controller: widget.controller)
              : PairingScreen(controller: widget.controller),
        );
      },
    );
  }
}
