import 'dart:async';
import 'package:material_ui/material_ui.dart';
import '../models/pa_protocol.dart';
import '../state/pa_controller.dart';
import '../theme/equaxis_theme.dart';

class PairingScreen extends StatefulWidget {
  const PairingScreen({super.key, required this.controller});
  final PaController controller;

  @override
  State<PairingScreen> createState() => _PairingScreenState();
}

class _PairingScreenState extends State<PairingScreen> {
  final _codeCtrl = TextEditingController();
  final _nameCtrl = TextEditingController();
  final _linkCtrl = TextEditingController();
  late final TextEditingController _relayCtrl;
  final _tokenCtrl = TextEditingController();
  bool _obscureToken = true;
  bool _submitting = false;

  @override
  void initState() {
    super.initState();
    _relayCtrl = TextEditingController(text: widget.controller.relayUrl);
  }

  @override
  void dispose() {
    _codeCtrl.dispose();
    _nameCtrl.dispose();
    _linkCtrl.dispose();
    _relayCtrl.dispose();
    _tokenCtrl.dispose();
    super.dispose();
  }

  Future<void> _submitSixDigitCode() async {
    if (_submitting) return;
    final digits = _codeCtrl.text.replaceAll(RegExp(r'\D+'), '');
    if (digits.length != 6) {
      ScaffoldMessenger.of(context).showSnackBar(
        const SnackBar(content: Text('请输入 6 位数字配对码')),
      );
      return;
    }
    setState(() => _submitting = true);
    try {
      await widget.controller.claimPairing(
        relayOverride: _relayCtrl.text.trim(),
        pairCode: digits,
        deviceName: _nameCtrl.text.trim(),
      );
    } finally {
      if (mounted) {
        setState(() => _submitting = false);
      }
    }
  }

  Future<void> _submitPairLink() async {
    if (_submitting) return;
    final parsed = parsePairInputText(_linkCtrl.text);
    if (parsed.token != null && parsed.token!.isNotEmpty) {
      setState(() => _submitting = true);
      try {
        await widget.controller.connectManual(
          relayUrl: parsed.relayUrl ?? _relayCtrl.text,
          token: parsed.token!,
        );
      } finally {
        if (mounted) setState(() => _submitting = false);
      }
      return;
    }
    if (parsed.pairId != null && parsed.pairId!.isNotEmpty) {
      setState(() => _submitting = true);
      try {
        await widget.controller.claimPairing(
          relayOverride: parsed.relayUrl ?? _relayCtrl.text,
          pairId: parsed.pairId,
          deviceName: _nameCtrl.text.trim(),
        );
      } finally {
        if (mounted) setState(() => _submitting = false);
      }
      return;
    }
    ScaffoldMessenger.of(context).showSnackBar(
      const SnackBar(content: Text('未识别到有效的配对链接 (#pair=...)')),
    );
  }

  Future<void> _submitManualConnect() async {
    if (_submitting) return;
    setState(() => _submitting = true);
    try {
      await widget.controller.connectManual(
        relayUrl: _relayCtrl.text,
        token: _tokenCtrl.text,
      );
    } finally {
      if (mounted) setState(() => _submitting = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final p = EquaxisPalette.of(context);
    final c = widget.controller;
    final pending = c.pendingPair;

    return Scaffold(
      body: SafeArea(
        child: Center(
          child: SingleChildScrollView(
            padding: const EdgeInsets.all(20),
            child: ConstrainedBox(
              constraints: const BoxConstraints(maxWidth: 420),
              child: Material(
                color: p.surface,
                shape: RoundedRectangleBorder(
                  borderRadius: BorderRadius.circular(kEquaxisCardRadius),
                  side: BorderSide(color: p.borderSubtle),
                ),
                child: Padding(
                  padding: const EdgeInsets.all(18),
                  child: Column(
                  crossAxisAlignment: CrossAxisAlignment.stretch,
                  children: [
                    Row(
                      children: [
                        const EquaxisMark(size: 30),
                        const SizedBox(width: 10),
                        Expanded(
                          child: Column(
                            crossAxisAlignment: CrossAxisAlignment.start,
                            children: [
                              Text(
                                '连接 Equaxis 远控工作台',
                                style: TextStyle(
                                  fontSize: 16,
                                  fontWeight: FontWeight.w600,
                                  color: p.textStrong,
                                ),
                              ),
                              Text(
                                c.relayUrl,
                                maxLines: 1,
                                overflow: TextOverflow.ellipsis,
                                style: TextStyle(fontSize: 11.5, color: p.textMuted),
                              ),
                            ],
                          ),
                        ),
                      ],
                    ),
                    const SizedBox(height: 12),
                    Wrap(
                      spacing: 6,
                      children: EquaxisThemeMode.values.map((m) {
                        final selected = c.themeMode == m;
                        return ChoiceChip(
                          label: Text(m.label),
                          selected: selected,
                          onSelected: (_) => c.setThemeMode(m),
                        );
                      }).toList(),
                    ),
                    if (c.authError.isNotEmpty) ...[
                      const SizedBox(height: 12),
                      Container(
                        padding: const EdgeInsets.all(10),
                        decoration: BoxDecoration(
                          color: p.danger.withValues(alpha: 0.12),
                          borderRadius: BorderRadius.circular(kEquaxisCtrlRadius),
                          border: Border.all(color: p.danger.withValues(alpha: 0.5)),
                        ),
                        child: Text(
                          c.authError,
                          style: TextStyle(fontSize: 12.5, color: p.danger),
                        ),
                      ),
                    ],
                    const SizedBox(height: 14),
                    if (pending != null) ...[
                      Container(
                        padding: const EdgeInsets.all(14),
                        decoration: BoxDecoration(
                          color: p.accent.withValues(alpha: 0.1),
                          borderRadius: BorderRadius.circular(kEquaxisCardRadius),
                          border: Border.all(color: p.accent.withValues(alpha: 0.5)),
                        ),
                        child: Column(
                          children: [
                            Text(
                              '请在已授权电脑确认接入',
                              style: TextStyle(
                                fontWeight: FontWeight.w600,
                                color: p.textStrong,
                              ),
                            ),
                            const SizedBox(height: 6),
                            Text(
                              pending.verifyCode,
                              key: const Key('pair_verify_code'),
                              style: TextStyle(
                                fontSize: 28,
                                fontWeight: FontWeight.w700,
                                letterSpacing: 6,
                                fontFamily: 'monospace',
                                color: p.textStrong,
                              ),
                            ),
                            const SizedBox(height: 6),
                            Text(
                              pending.statusText,
                              style: TextStyle(fontSize: 12, color: p.textMuted),
                            ),
                            const SizedBox(height: 10),
                            OutlinedButton(
                              onPressed: c.cancelPendingPair,
                              child: const Text('取消配对'),
                            ),
                          ],
                        ),
                      ),
                    ] else ...[
                      Text(
                        '输入电脑“远控设置”生成的 6 位配对码（5 分钟有效），无需手动复制 Token。',
                        style: TextStyle(fontSize: 12.5, color: p.textMuted),
                      ),
                      const SizedBox(height: 10),
                      TextField(
                        key: const Key('pair_code_input'),
                        controller: _codeCtrl,
                        keyboardType: TextInputType.number,
                        maxLength: 6,
                        decoration: const InputDecoration(
                          hintText: '输入 6 位数字配对码',
                          counterText: '',
                        ),
                      ),
                      const SizedBox(height: 8),
                      TextField(
                        key: const Key('pair_device_name'),
                        controller: _nameCtrl,
                        decoration: const InputDecoration(
                          hintText: '本机别名（如：我的手机，可选）',
                        ),
                      ),
                      const SizedBox(height: 10),
                      FilledButton(
                        key: const Key('pair_submit_btn'),
                        onPressed: _submitting ? null : () => unawaited(_submitSixDigitCode()),
                        style: FilledButton.styleFrom(
                          backgroundColor: p.accent,
                          foregroundColor: p.accentInk,
                          shape: RoundedRectangleBorder(
                            borderRadius: BorderRadius.circular(kEquaxisCtrlRadius),
                          ),
                        ),
                        child: Text(_submitting ? '正在配对…' : '使用 6 位配对码接入'),
                      ),
                      const SizedBox(height: 10),
                      Row(
                        children: [
                          Expanded(
                            child: TextField(
                              controller: _linkCtrl,
                              decoration: const InputDecoration(
                                hintText: '或粘贴二维码配对链接 (#pair=...)',
                              ),
                            ),
                          ),
                          const SizedBox(width: 8),
                          OutlinedButton(
                            key: const Key('pair_link_submit_btn'),
                            onPressed: _submitting ? null : () => unawaited(_submitPairLink()),
                            child: const Text('解析'),
                          ),
                        ],
                      ),
                    ],
                    const SizedBox(height: 12),
                    Theme(
                      data: Theme.of(context).copyWith(dividerColor: Colors.transparent),
                      child: ExpansionTile(
                        key: const Key('adv_auth_tile'),
                        tilePadding: EdgeInsets.zero,
                        title: Text(
                          '高级：自定义 Relay 地址与手工密钥',
                          style: TextStyle(fontSize: 12.5, color: p.textMuted),
                        ),
                        children: [
                          TextField(
                            controller: _relayCtrl,
                            keyboardType: TextInputType.url,
                            decoration: const InputDecoration(
                              labelText: 'Relay 地址',
                              hintText: 'https://...',
                            ),
                          ),
                          const SizedBox(height: 8),
                          TextField(
                            controller: _tokenCtrl,
                            obscureText: _obscureToken,
                            decoration: InputDecoration(
                              labelText: 'PA Token',
                              hintText: 'eqdv_... 或 eqpa_...',
                              suffixIcon: IconButton(
                                tooltip: _obscureToken ? '显示密钥' : '隐藏密钥',
                                icon: Icon(_obscureToken ? Icons.visibility : Icons.visibility_off),
                                onPressed: () => setState(() => _obscureToken = !_obscureToken),
                              ),
                            ),
                          ),
                          const SizedBox(height: 8),
                          Align(
                            alignment: Alignment.centerRight,
                            child: OutlinedButton(
                              key: const Key('manual_connect_btn'),
                              onPressed:
                                  _submitting ? null : () => unawaited(_submitManualConnect()),
                              child: const Text('手工密钥连接'),
                            ),
                          ),
                        ],
                      ),
                    ),
                  ],
                ),
                ),
              ),
            ),
          ),
        ),
      ),
    );
  }
}
