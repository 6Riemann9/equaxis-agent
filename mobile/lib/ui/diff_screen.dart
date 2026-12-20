import 'dart:async';
import 'package:material_ui/material_ui.dart';
import '../models/pa_protocol.dart';
import '../state/pa_controller.dart';
import '../theme/equaxis_theme.dart';
import 'files_screen.dart';

class DiffScreen extends StatefulWidget {
  const DiffScreen({super.key, required this.controller});
  final PaController controller;

  @override
  State<DiffScreen> createState() => _DiffScreenState();
}

class _DiffScreenState extends State<DiffScreen> {
  final _filterCtrl = TextEditingController();
  String _filterQuery = '';

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (!mounted) return;
      widget.controller.loadDiff();
    });
  }

  @override
  void dispose() {
    _filterCtrl.dispose();
    super.dispose();
  }

  void _openSourceFile(String filePath) {
    Navigator.of(context).push(
      MaterialPageRoute(
        builder: (_) => FilesScreen(
          controller: widget.controller,
          initialFilePath: filePath,
        ),
      ),
    );
  }

  Future<void> _quoteToChat(String filePath) async {
    await widget.controller.appendFileReferenceToDraft(filePath);
    if (!mounted) return;
    Navigator.of(context).popUntil((route) => route.isFirst);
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
        final staged = c.diffStaged;
        final patchInfo = sf.isNotEmpty ? c.diffPatchFor(sf, staged: staged) : null;

        final q = _filterQuery.trim().toLowerCase();
        final filteredFiles = q.isEmpty
            ? ov.files
            : ov.files
                .where((f) => f.path.toLowerCase().contains(q) || f.status.toLowerCase().contains(q))
                .toList();
        var totalAdded = 0;
        var totalRemoved = 0;
        for (final f in filteredFiles) {
          totalAdded += f.added;
          totalRemoved += f.removed;
        }

        return Scaffold(
          appBar: AppBar(
            title: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                const Text('变更审查 (Diff)', style: TextStyle(fontSize: 15, fontWeight: FontWeight.w600)),
                Text(
                  ov.branch.isNotEmpty
                      ? '分支: ${ov.branch}'
                      : (c.currentCwd.isEmpty ? '默认工作区' : c.currentCwd),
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
                Container(
                  width: double.infinity,
                  padding: const EdgeInsets.fromLTRB(10, 8, 10, 8),
                  decoration: BoxDecoration(
                    color: p.chrome,
                    border: Border(bottom: BorderSide(color: p.borderSubtle)),
                  ),
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.stretch,
                    children: [
                      Row(
                        children: [
                          Container(
                            padding: const EdgeInsets.all(2),
                            decoration: BoxDecoration(
                              color: p.input,
                              borderRadius: BorderRadius.circular(kEquaxisCtrlRadius),
                              border: Border.all(color: p.borderStrong),
                            ),
                            child: Row(
                              mainAxisSize: MainAxisSize.min,
                              children: [
                                _modeSegment(
                                  key: const Key('diff_mode_working'),
                                  label: '未暂存',
                                  active: !staged,
                                  p: p,
                                  onTap: () => c.setDiffStaged(false),
                                ),
                                _modeSegment(
                                  key: const Key('diff_mode_staged'),
                                  label: '已暂存',
                                  active: staged,
                                  p: p,
                                  onTap: () => c.setDiffStaged(true),
                                ),
                              ],
                            ),
                          ),
                          const Spacer(),
                          Container(
                            key: const Key('diff_totals_pill'),
                            padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 4),
                            decoration: BoxDecoration(
                              color: p.surface,
                              borderRadius: BorderRadius.circular(99),
                              border: Border.all(color: p.borderSubtle),
                            ),
                            child: Row(
                              mainAxisSize: MainAxisSize.min,
                              children: [
                                Text(
                                  '${filteredFiles.length} 文件',
                                  style: TextStyle(
                                    fontSize: 11,
                                    color: p.textSecondary,
                                    fontFeatures: const [FontFeature.tabularFigures()],
                                  ),
                                ),
                                const SizedBox(width: 6),
                                Text(
                                  '+$totalAdded',
                                  style: TextStyle(
                                    fontSize: 11,
                                    fontWeight: FontWeight.w600,
                                    color: p.diffAddText,
                                    fontFeatures: const [FontFeature.tabularFigures()],
                                  ),
                                ),
                                const SizedBox(width: 4),
                                Text(
                                  '-$totalRemoved',
                                  style: TextStyle(
                                    fontSize: 11,
                                    fontWeight: FontWeight.w600,
                                    color: p.diffDelText,
                                    fontFeatures: const [FontFeature.tabularFigures()],
                                  ),
                                ),
                              ],
                            ),
                          ),
                        ],
                      ),
                      const SizedBox(height: 8),
                      TextField(
                        key: const Key('diff_filter_input'),
                        controller: _filterCtrl,
                        onChanged: (v) => setState(() => _filterQuery = v),
                        decoration: InputDecoration(
                          hintText: '筛选变更文件名…',
                          isDense: true,
                          prefixIcon: Icon(Icons.search, size: 17, color: p.textMuted),
                          suffixIcon: _filterQuery.isNotEmpty
                              ? IconButton(
                                  tooltip: '清除筛选',
                                  icon: const Icon(Icons.close, size: 16),
                                  onPressed: () {
                                    _filterCtrl.clear();
                                    setState(() => _filterQuery = '');
                                  },
                                )
                              : null,
                        ),
                      ),
                    ],
                  ),
                ),
                if (ov.error.isNotEmpty)
                  Container(
                    width: double.infinity,
                    padding: const EdgeInsets.all(10),
                    color: p.danger.withValues(alpha: 0.12),
                    child: Text(ov.error, style: TextStyle(color: p.danger, fontSize: 12.5)),
                  ),
                SizedBox(
                  height: 185,
                  child: c.diffLoading && ov.files.isEmpty
                      ? const Center(child: CircularProgressIndicator())
                      : ov.files.isEmpty
                          ? Center(
                              child: Text('当前分支暂无未提交更改', style: TextStyle(color: p.textMuted)),
                            )
                          : filteredFiles.isEmpty
                              ? Center(
                                  child: Text('没有匹配的变更文件', style: TextStyle(color: p.textMuted)),
                                )
                              : ListView.builder(
                                  padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 6),
                                  itemCount: filteredFiles.length,
                                  itemBuilder: (context, index) => _buildFileRow(
                                    c,
                                    filteredFiles[index],
                                    selected: filteredFiles[index].path == sf,
                                    staged: staged,
                                    p: p,
                                  ),
                                ),
                ),
                Divider(height: 1, color: p.borderSubtle),
                if (sf.isNotEmpty)
                  Container(
                    key: const Key('diff_patch_header'),
                    width: double.infinity,
                    padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 6),
                    decoration: BoxDecoration(
                      color: p.chrome,
                      border: Border(bottom: BorderSide(color: p.borderSubtle)),
                    ),
                    child: Row(
                      children: [
                        Expanded(
                          child: Row(
                            children: [
                              Flexible(
                                child: Text(
                                  sf,
                                  maxLines: 1,
                                  overflow: TextOverflow.ellipsis,
                                  style: TextStyle(
                                    fontSize: 11.5,
                                    fontFamily: 'monospace',
                                    color: p.textStrong,
                                  ),
                                ),
                              ),
                              const SizedBox(width: 6),
                              Container(
                                padding: const EdgeInsets.symmetric(horizontal: 5, vertical: 1),
                                decoration: BoxDecoration(
                                  color: p.accent.withValues(alpha: 0.14),
                                  borderRadius: BorderRadius.circular(99),
                                ),
                                child: Text(
                                  staged ? '已暂存' : '未暂存',
                                  style: TextStyle(
                                    fontSize: 10,
                                    fontWeight: FontWeight.w600,
                                    color: p.accent,
                                  ),
                                ),
                              ),
                            ],
                          ),
                        ),
                        const SizedBox(width: 6),
                        TextButton.icon(
                          key: const Key('diff_open_source_btn'),
                          style: TextButton.styleFrom(
                            visualDensity: VisualDensity.compact,
                            padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 4),
                            minimumSize: Size.zero,
                          ),
                          onPressed: () => _openSourceFile(sf),
                          icon: const Icon(Icons.description_outlined, size: 14),
                          label: const Text('原文件', style: TextStyle(fontSize: 11.5)),
                        ),
                        TextButton.icon(
                          key: const Key('diff_quote_chat_btn'),
                          style: TextButton.styleFrom(
                            visualDensity: VisualDensity.compact,
                            padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 4),
                            minimumSize: Size.zero,
                          ),
                          onPressed: () => unawaited(_quoteToChat(sf)),
                          icon: const Icon(Icons.alternate_email, size: 14),
                          label: const Text('引用', style: TextStyle(fontSize: 11.5)),
                        ),
                      ],
                    ),
                  ),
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
                                    child: Padding(
                                      padding: const EdgeInsets.all(16),
                                      child: Column(
                                        mainAxisSize: MainAxisSize.min,
                                        children: [
                                          Text(
                                            patchInfo.error,
                                            textAlign: TextAlign.center,
                                            style: TextStyle(color: p.danger),
                                          ),
                                          const SizedBox(height: 8),
                                          OutlinedButton(
                                            onPressed: () => c.loadDiffFile(
                                              sf,
                                              staged: staged,
                                              forceRefresh: true,
                                            ),
                                            child: const Text('重试'),
                                          ),
                                        ],
                                      ),
                                    ),
                                  )
                                : patchInfo.patch.trim().isEmpty
                                    ? Center(
                                        child: Text(
                                          staged
                                              ? '该文件当前无已暂存变更 (Staged)'
                                              : '该文件当前无未暂存变更 (Working)',
                                          style: TextStyle(color: p.textMuted, fontSize: 12.5),
                                        ),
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
                                                  padding: const EdgeInsets.symmetric(
                                                    horizontal: 12,
                                                    vertical: 4,
                                                  ),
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

  Widget _modeSegment({
    required Key key,
    required String label,
    required bool active,
    required EquaxisPalette p,
    required VoidCallback onTap,
  }) {
    return InkWell(
      key: key,
      borderRadius: BorderRadius.circular(kEquaxisCtrlRadius - 2),
      onTap: onTap,
      child: Container(
        padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 4),
        decoration: BoxDecoration(
          color: active ? p.elevated : Colors.transparent,
          borderRadius: BorderRadius.circular(kEquaxisCtrlRadius - 2),
          border: active ? Border.all(color: p.borderSubtle) : null,
        ),
        child: Text(
          label,
          style: TextStyle(
            fontSize: 12,
            fontWeight: active ? FontWeight.w600 : FontWeight.w400,
            color: active ? p.accent : p.textMuted,
          ),
        ),
      ),
    );
  }

  Widget _buildFileRow(
    PaController c,
    PaDiffFileEntry f, {
    required bool selected,
    required bool staged,
    required EquaxisPalette p,
  }) {
    return InkWell(
      borderRadius: BorderRadius.circular(kEquaxisCtrlRadius),
      onTap: () => c.loadDiffFile(f.path, staged: staged),
      child: Container(
        padding: const EdgeInsets.fromLTRB(8, 5, 4, 5),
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
            const SizedBox(width: 7),
            Expanded(
              child: Text(
                f.path,
                overflow: TextOverflow.ellipsis,
                style: const TextStyle(fontSize: 12, fontFamily: 'monospace'),
              ),
            ),
            if (f.added > 0)
              Text(
                ' +${f.added}',
                style: TextStyle(
                  fontSize: 11,
                  color: p.diffAddText,
                  fontFeatures: const [FontFeature.tabularFigures()],
                ),
              ),
            if (f.removed > 0)
              Text(
                ' -${f.removed}',
                style: TextStyle(
                  fontSize: 11,
                  color: p.diffDelText,
                  fontFeatures: const [FontFeature.tabularFigures()],
                ),
              ),
            IconButton(
              tooltip: '查看原文件',
              visualDensity: VisualDensity.compact,
              constraints: const BoxConstraints(minWidth: 28, minHeight: 28),
              padding: EdgeInsets.zero,
              icon: Icon(Icons.description_outlined, size: 15, color: p.textMuted),
              onPressed: () => _openSourceFile(f.path),
            ),
            IconButton(
              tooltip: '引用到对话',
              visualDensity: VisualDensity.compact,
              constraints: const BoxConstraints(minWidth: 28, minHeight: 28),
              padding: EdgeInsets.zero,
              icon: Icon(Icons.alternate_email, size: 15, color: p.textMuted),
              onPressed: () => unawaited(_quoteToChat(f.path)),
            ),
          ],
        ),
      ),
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
