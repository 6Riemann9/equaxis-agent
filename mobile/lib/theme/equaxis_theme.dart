import 'package:material_ui/material_ui.dart';

/// 与 Equaxis Desktop 严格对齐的三套品牌主题枚举
enum EquaxisThemeMode {
  obsidian('obsidian', '暮墨'),
  celadon('celadon', '瓷青'),
  atelier('atelier', '宣纸');

  const EquaxisThemeMode(this.key, this.label);
  final String key;
  final String label;

  static EquaxisThemeMode fromKey(String? raw) {
    for (final m in values) {
      if (m.key == raw) return m;
    }
    if (raw == 'dark') return obsidian;
    if (raw == 'light') return celadon;
    return obsidian;
  }
}

/// 桌面同款双圆角常量：控件 6px、卡片 10px
const double kEquaxisCtrlRadius = 6.0;
const double kEquaxisCardRadius = 10.0;

/// Equaxis 语义配色扩展（完整复刻 desktop/src/renderer/styles/globals.css）
@immutable
class EquaxisPalette extends ThemeExtension<EquaxisPalette> {
  const EquaxisPalette({
    required this.mode,
    required this.isDark,
    required this.canvas,
    required this.sidebar,
    required this.chrome,
    required this.surface,
    required this.elevated,
    required this.input,
    required this.borderSubtle,
    required this.borderStrong,
    required this.textPrimary,
    required this.textProse,
    required this.textStrong,
    required this.textSecondary,
    required this.textMuted,
    required this.accent,
    required this.accentInk,
    required this.ok,
    required this.warn,
    required this.danger,
    required this.diffAddBg,
    required this.diffAddText,
    required this.diffDelBg,
    required this.diffDelText,
    required this.markArchPrimary,
    required this.markArchSecondary,
    required this.markDotMuted,
    required this.markAccent,
  });

  final EquaxisThemeMode mode;
  final bool isDark;
  final Color canvas;
  final Color sidebar;
  final Color chrome;
  final Color surface;
  final Color elevated;
  final Color input;
  final Color borderSubtle;
  final Color borderStrong;
  final Color textPrimary;
  final Color textProse;
  final Color textStrong;
  final Color textSecondary;
  final Color textMuted;
  final Color accent;
  final Color accentInk;
  final Color ok;
  final Color warn;
  final Color danger;
  final Color diffAddBg;
  final Color diffAddText;
  final Color diffDelBg;
  final Color diffDelText;
  final Color markArchPrimary;
  final Color markArchSecondary;
  final Color markDotMuted;
  final Color markAccent;

  static const obsidian = EquaxisPalette(
    mode: EquaxisThemeMode.obsidian,
    isDark: true,
    canvas: Color(0xFF181C1C),
    sidebar: Color(0xFF111415),
    chrome: Color(0xFF151818),
    surface: Color(0xFF212526),
    elevated: Color(0xFF2B2F30),
    input: Color(0xFF1C1F20),
    borderSubtle: Color(0x1FDCE2E2),
    borderStrong: Color(0x38DCE2E2),
    textPrimary: Color(0xFFE3E7E7),
    textProse: Color(0xFFDCDFE0),
    textStrong: Color(0xFFEEF1F1),
    textSecondary: Color(0xFFC6CBCB),
    textMuted: Color(0xFFB4B9BA),
    accent: Color(0xFF7BD1BE),
    accentInk: Color(0xFF101A17),
    ok: Color(0xFF7ACB91),
    warn: Color(0xFFEDC277),
    danger: Color(0xFFF99CA1),
    diffAddBg: Color(0x1F7ACB91),
    diffAddText: Color(0xFF9ADDAB),
    diffDelBg: Color(0x21F99CA1),
    diffDelText: Color(0xFFFEB1B5),
    markArchPrimary: Color(0xFFE3E7E7),
    markArchSecondary: Color(0xFF9CA5A6),
    markDotMuted: Color(0xFF737D7E),
    markAccent: Color(0xFF7BD1BE),
  );

  static const celadon = EquaxisPalette(
    mode: EquaxisThemeMode.celadon,
    isDark: false,
    canvas: Color(0xFFF2F7F9),
    sidebar: Color(0xFFE9EFF2),
    chrome: Color(0xFFEBF1F4),
    surface: Color(0xFFF9FCFE),
    elevated: Color(0xFFFFFFFF),
    input: Color(0xFFF9FCFE),
    borderSubtle: Color(0x1C14222C),
    borderStrong: Color(0x3614222C),
    textPrimary: Color(0xFF192026),
    textProse: Color(0xFF2B3338),
    textStrong: Color(0xFF0C1419),
    textSecondary: Color(0xFF4A5358),
    textMuted: Color(0xFF646C71),
    accent: Color(0xFF286383),
    accentInk: Color(0xFFF8FBFC),
    ok: Color(0xFF196144),
    warn: Color(0xFF8E5A14),
    danger: Color(0xFF9A2C32),
    diffAddBg: Color(0x17196144),
    diffAddText: Color(0xFF1C5D42),
    diffDelBg: Color(0x179A2C32),
    diffDelText: Color(0xFF932B30),
    markArchPrimary: Color(0xFF141E25),
    markArchSecondary: Color(0xFF4A5358),
    markDotMuted: Color(0xFF7C858B),
    markAccent: Color(0xFF196144),
  );

  static const atelier = EquaxisPalette(
    mode: EquaxisThemeMode.atelier,
    isDark: false,
    canvas: Color(0xFFF7F5EF),
    sidebar: Color(0xFFEFECE4),
    chrome: Color(0xFFF0EEE6),
    surface: Color(0xFFFCFBF8),
    elevated: Color(0xFFFFFFFF),
    input: Color(0xFFFCFBF8),
    borderSubtle: Color(0x181E1A14),
    borderStrong: Color(0x2E1E1A14),
    textPrimary: Color(0xFF1F1D19),
    textProse: Color(0xFF302D29),
    textStrong: Color(0xFF12100E),
    textSecondary: Color(0xFF524E48),
    textMuted: Color(0xFF6C6861),
    accent: Color(0xFF9D4219),
    accentInk: Color(0xFFFCFBF8),
    ok: Color(0xFF1C6142),
    warn: Color(0xFF8D5B11),
    danger: Color(0xFF942337),
    diffAddBg: Color(0x171C6142),
    diffAddText: Color(0xFF1F5D40),
    diffDelBg: Color(0x17942337),
    diffDelText: Color(0xFF8E2436),
    markArchPrimary: Color(0xFF1F1D19),
    markArchSecondary: Color(0xFF524E48),
    markDotMuted: Color(0xFF857F76),
    markAccent: Color(0xFF1C6142),
  );

  static EquaxisPalette ofMode(EquaxisThemeMode mode) {
    switch (mode) {
      case EquaxisThemeMode.obsidian:
        return obsidian;
      case EquaxisThemeMode.celadon:
        return celadon;
      case EquaxisThemeMode.atelier:
        return atelier;
    }
  }

  static EquaxisPalette of(BuildContext context) {
    return Theme.of(context).extension<EquaxisPalette>() ?? obsidian;
  }

  @override
  EquaxisPalette copyWith({EquaxisThemeMode? mode}) {
    return mode != null ? ofMode(mode) : this;
  }

  @override
  EquaxisPalette lerp(EquaxisPalette? other, double t) {
    if (other == null) return this;
    return t < 0.5 ? this : other;
  }
}

ThemeData buildEquaxisTheme(EquaxisThemeMode mode) {
  final p = EquaxisPalette.ofMode(mode);
  final scheme = ColorScheme(
    brightness: p.isDark ? Brightness.dark : Brightness.light,
    primary: p.accent,
    onPrimary: p.accentInk,
    secondary: p.surface,
    onSecondary: p.textPrimary,
    error: p.danger,
    onError: p.isDark ? const Color(0xFF191E1E) : Colors.white,
    surface: p.surface,
    onSurface: p.textPrimary,
  );
  return ThemeData(
    useMaterial3: true,
    brightness: p.isDark ? Brightness.dark : Brightness.light,
    colorScheme: scheme,
    scaffoldBackgroundColor: p.canvas,
    dividerColor: p.borderSubtle,
    appBarTheme: AppBarTheme(
      backgroundColor: p.chrome,
      foregroundColor: p.textStrong,
      elevation: 0,
      scrolledUnderElevation: 0,
    ),
    drawerTheme: DrawerThemeData(backgroundColor: p.sidebar),
    inputDecorationTheme: InputDecorationTheme(
      filled: true,
      fillColor: p.input,
      contentPadding: const EdgeInsets.symmetric(horizontal: 10, vertical: 9),
      border: OutlineInputBorder(
        borderRadius: BorderRadius.circular(kEquaxisCtrlRadius),
        borderSide: BorderSide(color: p.borderSubtle),
      ),
      enabledBorder: OutlineInputBorder(
        borderRadius: BorderRadius.circular(kEquaxisCtrlRadius),
        borderSide: BorderSide(color: p.borderSubtle),
      ),
      focusedBorder: OutlineInputBorder(
        borderRadius: BorderRadius.circular(kEquaxisCtrlRadius),
        borderSide: BorderSide(color: p.accent),
      ),
    ),
    extensions: [p],
  );
}

/// 精确绘制 Equaxis 双拱与锚点 5 路径矢量标志
class EquaxisMark extends StatelessWidget {
  const EquaxisMark({super.key, this.size = 24});
  final double size;

  @override
  Widget build(BuildContext context) {
    final palette = EquaxisPalette.of(context);
    return SizedBox(
      width: size,
      height: size,
      child: CustomPaint(painter: _EquaxisMarkPainter(palette)),
    );
  }
}

class _EquaxisMarkPainter extends CustomPainter {
  _EquaxisMarkPainter(this.palette);
  final EquaxisPalette palette;

  @override
  void paint(Canvas canvas, Size size) {
    final sx = size.width / 100.0;
    final sy = size.height / 100.0;
    canvas.save();
    canvas.scale(sx, sy);

    // 1. 左主拱
    final archLeft = Path()
      ..moveTo(24.8, 78.05)
      ..arcToPoint(const Offset(22.8, 80.05), radius: const Radius.circular(2), clockwise: true)
      ..lineTo(16, 80.05)
      ..arcToPoint(const Offset(14, 78.05), radius: const Radius.circular(2), clockwise: true)
      ..lineTo(14, 39.85)
      ..arcToPoint(const Offset(62.4, 39.85), radius: const Radius.circular(24.2), clockwise: true)
      ..lineTo(62.4, 43.25)
      ..arcToPoint(const Offset(60.5, 45.15), radius: const Radius.circular(1.9), clockwise: true)
      ..lineTo(56.1, 45.15)
      ..arcToPoint(const Offset(54.2, 43.25), radius: const Radius.circular(1.9), clockwise: true)
      ..lineTo(54.2, 39.85)
      ..arcToPoint(const Offset(24.8, 39.85), radius: const Radius.circular(14.7), clockwise: false)
      ..close();
    canvas.drawPath(archLeft, Paint()..color = palette.markArchPrimary);

    // 2. 右次拱
    final archRight = Path()
      ..moveTo(37, 58.25)
      ..arcToPoint(const Offset(44.8, 58.25), radius: const Radius.circular(3.9), clockwise: true)
      ..lineTo(44.8, 59.85)
      ..arcToPoint(const Offset(74.2, 59.85), radius: const Radius.circular(14.7), clockwise: false)
      ..arcToPoint(const Offset(86, 59.85), radius: const Radius.circular(5.9), clockwise: true)
      ..arcToPoint(const Offset(37, 59.85), radius: const Radius.circular(24.5), clockwise: true)
      ..close();
    canvas.drawPath(archRight, Paint()..color = palette.markArchSecondary);

    // 3. 左圆点
    canvas.drawCircle(
      const Offset(39.5, 39.85),
      5.3,
      Paint()..color = palette.markDotMuted,
    );

    // 4. 右圆点
    canvas.drawCircle(
      const Offset(59.5, 59.85),
      5.3,
      Paint()..color = palette.markAccent,
    );

    // 5. 右上角锚点
    final anchor = Path()
      ..moveTo(67.569, 15.65)
      ..lineTo(79.6, 15.65)
      ..arcToPoint(const Offset(85, 21.05), radius: const Radius.circular(5.4), clockwise: true)
      ..lineTo(85, 39.15)
      ..arcToPoint(const Offset(74.2, 39.15), radius: const Radius.circular(5.4), clockwise: true)
      ..lineTo(74.2, 39.85)
      ..arcToPoint(const Offset(65.369, 18.65), radius: const Radius.circular(34.7), clockwise: false)
      ..arcToPoint(const Offset(67.569, 15.65), radius: const Radius.circular(2.6), clockwise: true)
      ..close();
    canvas.drawPath(anchor, Paint()..color = palette.markAccent);

    canvas.restore();
  }

  @override
  bool shouldRepaint(covariant _EquaxisMarkPainter oldDelegate) {
    return oldDelegate.palette != palette;
  }
}
