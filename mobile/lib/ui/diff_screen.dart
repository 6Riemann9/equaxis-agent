import 'package:material_ui/material_ui.dart';
import '../state/pa_controller.dart';
import '../theme/equaxis_theme.dart';

class DiffScreen extends StatefulWidget {
  const DiffScreen({super.key, required this.controller});
  final PaController controller;

  @override
  State<DiffScreen> createState() => _DiffScreenState();
}

class _DiffScreenState extends State<DiffScreen> {
  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addPostFrameCallback((_) {
      widget.controller.loadDiff();
    });
  }

  @override
  Widget build(BuildContext context) {
    final p = EquaxisPalette.of(context);
    return AnimatedBuilder(
      animation: widget.controller,
      builder: (context, _) {
        final c = widget.controller;
        final ov = c.diffOverview;
        final sf = c.selectedDiffPath;
        final patchInfo = sf.isNotEmpty ? c.diffPatches[sf] : null;

        return Scaffold(
          appBar: AppBar(
            title: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                const Text('变更审查 (Diff)', style: TextStyle(fontSize: 15, fontWeight: FontWeight.w600)),
                Text(
                  ov.branch.isNotEmpty ? '分支: ${ov.branch}' : (c.currentCwd.isEmpty ? '默认工作区' : c.currentCwd),
                  style: TextStyle(fontSize: 11, color: p.textMuted),
                  overflow: TextOverflow.ellipsis,
                ),
              ],
            ),
            actions: [
              IconButton(
                tooltip: '刷新变更',
                onPressed: c.loadDiff,
                icon: const Icon(Icons.refresh),
              ),
            ],
          ),
          body: SafeArea(
            child: Column(
              children: [
                if (ov.error.isNotEmpty)
                  Container(
                    width: double.infinity,
                    padding: const EdgeInsets.all(10),
                    color: p.danger.withValues(alpha: 0.12),
                    child: Text(ov.error, style: TextStyle(color: p.danger, fontSize: 12.5)),
                  ),
                SizedBox(
                  height: 180,
                  child: c.diffLoading && ov.files.isEmpty
                      ? const Center(child: CircularProgressIndicator())
                      : ov.files.isEmpty
                          ? Center(
                              child: Text('当前分支暂无未提交更改', style: TextStyle(color: p.textMuted)),
                            )
                          : ListView.builder(
                              padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 6),
                              itemCount: ov.files.length,
                              itemBuilder: (context, index) {
                                final f = ov.files[index];
                                final selected = f.path == sf;
                                return InkWell(
                                  borderRadius: BorderRadius.circular(kEquaxisCtrlRadius),
                                  onTap: () => c.loadDiffFile(f.path),
                                  child: Container(
                                    padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 7),
                                    margin: const EdgeInsets.symmetric(vertical: 2),
                                    decoration: BoxDecoration(
                                      color: selected ? p.accent.withValues(alpha: 0.12) : Colors.transparent,
                                      borderRadius: BorderRadius.circular(kEquaxisCtrlRadius),
                                      border: Border.all(
                                        color: selected ? p.accent : p.borderSubtle,
                                      ),
                                    ),
                                    child: Row(
                                      children: [
                                        Container(
                                          padding: const EdgeInsets.symmetric(horizontal: 5, vertical: 1),
                                          decoration: BoxDecoration(
                                            color: p.elevated,
                                            borderRadius: BorderRadius.circular(4),
                                          ),
                                          child: Text(
                                            f.status,
                                            style: TextStyle(
                                              fontSize: 10.5,
                                              fontFamily: 'monospace',
                                              color: f.status.contains('D') ? p.danger : p.ok,
                                            ),
                                          ),
                                        ),
                                        const SizedBox(width: 8),
                                        Expanded(
                                          child: Text(
                                            f.path,
                                            overflow: TextOverflow.ellipsis,
                                            style: const TextStyle(fontSize: 12, fontFamily: 'monospace'),
                                          ),
                                        ),
                                        if (f.added > 0)
                                          Text(' +${f.added}',
                                              style: TextStyle(fontSize: 11, color: p.diffAddText)),
                                        if (f.removed > 0)
                                          Text(' -${f.removed}',
                                              style: TextStyle(fontSize: 11, color: p.diffDelText)),
                                      ],
                                    ),
                                  ),
                                );
                              },
                            ),
                ),
                Divider(height: 1, color: p.borderSubtle),
                Expanded(
                  child: Container(
                    width: double.infinity,
                    color: p.input,
                    child: patchInfo == null
                        ? Center(
                            child: Text('点击上方文件查看代码变更', style: TextStyle(color: p.textMuted)),
                          )
                        : patchInfo.loading
                            ? const Center(child: CircularProgressIndicator())
                            : patchInfo.error.isNotEmpty
                                ? Center(
                                    child: Text(patchInfo.error, style: TextStyle(color: p.danger)),
                                  )
                                : SingleChildScrollView(
                                    padding: const EdgeInsets.symmetric(vertical: 8),
                                    child: SingleChildScrollView(
                                      scrollDirection: Axis.horizontal,
                                      child: Column(
                                        crossAxisAlignment: CrossAxisAlignment.start,
                                        children: [
                                          if (patchInfo.truncated)
                                            Padding(
                                              padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 4),
                                              child: Text(
                                                '补丁过大，已按 384 KiB 预算截断',
                                                style: TextStyle(color: p.warn, fontSize: 11.5),
                                              ),
                                            ),
                                          for (final line in patchInfo.patch.split('\n'))
                                            _buildDiffLine(line, p),
                                        ],
                                      ),
                                    ),
                                  ),
                  ),
                ),
              ],
            ),
          ),
        );
      },
    );
  }

  Widget _buildDiffLine(String line, EquaxisPalette p) {
    Color? bg;
    Color fg = p.textSecondary;
    if (line.startsWith('+') && !line.startsWith('+++')) {
      bg = p.diffAddBg;
      fg = p.diffAddText;
    } else if (line.startsWith('-') && !line.startsWith('---')) {
      bg = p.diffDelBg;
      fg = p.diffDelText;
    } else if (line.startsWith('@@')) {
      bg = p.accent.withValues(alpha: 0.1);
      fg = p.accent;
    }
    return Container(
      color: bg,
      padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 1),
      child: Text(
        line.isEmpty ? ' ' : line,
        style: TextStyle(fontFamily: 'monospace', fontSize: 12, color: fg),
      ),
    );
  }
}
