import 'dart:async';
import 'dart:math' as math;
import 'package:flutter/services.dart';
import 'package:material_ui/material_ui.dart';
import '../models/pa_protocol.dart';
import '../state/pa_controller.dart';
import '../theme/equaxis_theme.dart';

const double kMaxCodeViewportWidth = 4096.0;

/// 文件预览解码与按行拆分记忆化缓存，防止后台 35ms 流式事件导致重复 Base64 解码与全文 split
class FilesPreviewMemoCache {
  String _imgRelPath = '';
  int _imgDataLen = -1;
  int _imgDataHash = 0;
  String? _imgDataRef;
  Uint8List? _imgBytes;
  int imageDecodeCount = 0;

  String _codeRelPath = '';
  int _codeLen = -1;
  int _codeHash = 0;
  String? _codeRef;
  List<String> _codeLines = const [''];
  int _codeMaxChars = 0;
  double _codeGutterWidth = 38.0;
  int codeSplitCount = 0;

  Uint8List? resolveImageBytes(PaRemoteFileReadState file) {
    final raw = file.dataUrl;
    if (file.mediaKind != 'image' || raw == null || raw.isEmpty) {
      return null;
    }
    final same = _imgRelPath == file.relPath &&
        (identical(_imgDataRef, raw) ||
            (_imgDataLen == raw.length && _imgDataHash == raw.hashCode));
    if (!same) {
      _imgRelPath = file.relPath;
      _imgDataLen = raw.length;
      _imgDataHash = raw.hashCode;
      _imgDataRef = raw;
      _imgBytes = file.decodeImageBytes();
      imageDecodeCount += 1;
    }
    return _imgBytes;
  }

  ({List<String> lines, int maxChars, double gutterWidth}) resolveCodeLayout(
    PaRemoteFileReadState file,
  ) {
    final content = file.content;
    final same = _codeRelPath == file.relPath &&
        (identical(_codeRef, content) ||
            (_codeLen == content.length && _codeHash == content.hashCode));
    if (!same) {
      final lines = content.isEmpty ? const [''] : content.split('\n');
      final lineDigits = math.max(2, lines.length.toString().length);
      final gutterWidth = (lineDigits * 8.0 + 18.0).clamp(38.0, 68.0);
      var maxChars = 0;
      for (final line in lines) {
        if (line.length > maxChars) maxChars = line.length;
      }
      _codeRelPath = file.relPath;
      _codeLen = content.length;
      _codeHash = content.hashCode;
      _codeRef = content;
      _codeLines = lines;
      _codeMaxChars = maxChars;
      _codeGutterWidth = gutterWidth;
      codeSplitCount += 1;
    }
    return (lines: _codeLines, maxChars: _codeMaxChars, gutterWidth: _codeGutterWidth);
  }

  void clear() {
    _imgRelPath = '';
    _imgDataLen = -1;
    _imgDataHash = 0;
    _imgDataRef = null;
    _imgBytes = null;
    _codeRelPath = '';
    _codeLen = -1;
    _codeHash = 0;
    _codeRef = null;
    _codeLines = const [''];
    _codeMaxChars = 0;
    _codeGutterWidth = 38.0;
  }
}

/// 远端工作区只读文件树浏览器与文件查看页（严格对齐 node-files.ts 协议）
class FilesScreen extends StatefulWidget {
  const FilesScreen({
    super.key,
    required this.controller,
    this.initialFilePath,
    this.previewCache,
  });

  final PaController controller;
  final String? initialFilePath;
  final FilesPreviewMemoCache? previewCache;

  @override
  State<FilesScreen> createState() => _FilesScreenState();
}

class _FilesScreenState extends State<FilesScreen> {
  final _filterCtrl = TextEditingController();
  final Set<String> _expandedDirs = {};
  late final FilesPreviewMemoCache _previewCache;
  String _filterQuery = '';
  bool _viewingFile = false;
  bool _openedDirectlyToFile = false;
  String _lastObservedNodeId = '';
  String _lastObservedCwd = '';
  bool _pendingContextReload = false;

  @override
  void initState() {
    super.initState();
    _previewCache = widget.previewCache ?? FilesPreviewMemoCache();
    _lastObservedNodeId = widget.controller.activeNodeId;
    _lastObservedCwd = widget.controller.currentCwd;
    final initial = _cleanRelPath(widget.initialFilePath ?? '');
    if (initial.isNotEmpty) {
      _viewingFile = true;
      _openedDirectlyToFile = true;
      final parentDir = initial.contains('/')
          ? initial.substring(0, initial.lastIndexOf('/'))
          : '';
      WidgetsBinding.instance.addPostFrameCallback((_) {
        if (!mounted) return;
        widget.controller.loadFileContent(initial);
        widget.controller.loadFiles(dirPath: parentDir);
      });
    } else {
      WidgetsBinding.instance.addPostFrameCallback((_) {
        if (!mounted) return;
        widget.controller.loadFiles();
      });
    }
  }

  void _syncContextIfChanged(PaController c) {
    final nodeId = c.activeNodeId;
    final cwd = c.currentCwd;
    if (nodeId == _lastObservedNodeId && cwd == _lastObservedCwd) return;
    _lastObservedNodeId = nodeId;
    _lastObservedCwd = cwd;
    _previewCache.clear();
    if (nodeId.isEmpty || _pendingContextReload) return;
    _pendingContextReload = true;
    WidgetsBinding.instance.addPostFrameCallback((_) {
      _pendingContextReload = false;
      if (!mounted) return;
      if (_viewingFile || _openedDirectlyToFile || _expandedDirs.isNotEmpty) {
        setState(() {
          _viewingFile = false;
          _openedDirectlyToFile = false;
          _expandedDirs.clear();
        });
      }
      widget.controller.loadFiles();
    });
  }

  @override
  void dispose() {
    _filterCtrl.dispose();
    super.dispose();
  }

  String _cleanRelPath(String raw) =>
      raw.trim().replaceAll('\\', '/').replaceFirst(RegExp(r'^/+'), '');

  String _basename(String raw) {
    final cleaned = raw.trim().replaceAll(RegExp(r'[\\/]+$'), '');
    if (cleaned.isEmpty) return '';
    final parts = cleaned.split(RegExp(r'[\\/]')).where((e) => e.isNotEmpty).toList();
    return parts.isEmpty ? cleaned : parts.last;
  }

  String _formatBytes(int? bytes) {
    if (bytes == null || bytes < 0) return '';
    if (bytes < 1024) return '$bytes B';
    if (bytes < 1024 * 1024) return '${(bytes / 1024).toStringAsFixed(1)} KB';
    return '${(bytes / (1024 * 1024)).toStringAsFixed(2)} MB';
  }

  Future<void> _copyToClipboard(String text, String okMsg) async {
    await Clipboard.setData(ClipboardData(text: text));
    if (!mounted) return;
    ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text(okMsg)));
  }

  Future<void> _quoteToChat(String relPath) async {
    await widget.controller.appendFileReferenceToDraft(relPath);
    if (!mounted) return;
    Navigator.of(context).popUntil((route) => route.isFirst);
  }

  void _openFile(String relPath) {
    widget.controller.loadFileContent(relPath);
    setState(() => _viewingFile = true);
  }

  void _enterDir(String dirPath) {
    _expandedDirs.clear();
    if (_filterQuery.isNotEmpty) {
      _filterCtrl.clear();
      _filterQuery = '';
    }
    widget.controller.loadFiles(dirPath: dirPath);
  }

  List<({PaRemoteFileNode node, int depth})> _flattenNodes(
    List<PaRemoteFileNode> roots,
    String query,
  ) {
    final out = <({PaRemoteFileNode node, int depth})>[];
    final q = query.trim().toLowerCase();
    if (q.isNotEmpty) {
      void collect(List<PaRemoteFileNode> nodes) {
        for (final n in nodes) {
          if (n.name.toLowerCase().contains(q) || n.relPath.toLowerCase().contains(q)) {
            out.add((node: n, depth: 0));
          }
          if (n.isDir && n.children != null) {
            collect(n.children!);
          }
        }
      }

      collect(roots);
      return out;
    }

    void walk(List<PaRemoteFileNode> nodes, int depth) {
      for (final n in nodes) {
        out.add((node: n, depth: depth));
        if (n.isDir && n.children != null && _expandedDirs.contains(n.relPath)) {
          walk(n.children!, depth + 1);
        }
      }
    }

    walk(roots, 0);
    return out;
  }

  @override
  Widget build(BuildContext context) {
    final p = EquaxisPalette.of(context);
    return AnimatedBuilder(
      animation: widget.controller,
      builder: (context, _) {
        final c = widget.controller;
        _syncContextIfChanged(c);
        final cwdName = _basename(c.currentCwd);
        final selectedPath = c.selectedFilePath;

        return Scaffold(
          appBar: AppBar(
            leading: _viewingFile && !_openedDirectlyToFile
                ? IconButton(
                    key: const Key('files_back_to_tree_btn'),
                    tooltip: '返回目录树',
                    icon: const Icon(Icons.arrow_back),
                    onPressed: () => setState(() => _viewingFile = false),
                  )
                : null,
            title: MediaQuery.withClampedTextScaling(
              maxScaleFactor: 1.25,
              child: Column(
                mainAxisSize: MainAxisSize.min,
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Text(
                    _viewingFile
                        ? (_basename(selectedPath).isNotEmpty ? _basename(selectedPath) : '文件预览')
                        : '工作区文件',
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: const TextStyle(fontSize: 15, fontWeight: FontWeight.w600),
                  ),
                  Text(
                    _viewingFile
                        ? (selectedPath.isNotEmpty ? selectedPath : (cwdName.isEmpty ? '默认工作区' : cwdName))
                        : (cwdName.isEmpty ? '默认工作区' : cwdName),
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: TextStyle(fontSize: 11, color: p.textMuted),
                  ),
                ],
              ),
            ),
            actions: [
              if (_viewingFile && _openedDirectlyToFile)
                IconButton(
                  key: const Key('files_toggle_tree_btn'),
                  tooltip: '浏览目录树',
                  icon: const Icon(Icons.account_tree_outlined, size: 20),
                  onPressed: () => setState(() {
                    _openedDirectlyToFile = false;
                    _viewingFile = false;
                  }),
                ),
              IconButton(
                key: const Key('files_refresh_btn'),
                tooltip: _viewingFile ? '重新读取文件' : '刷新目录',
                icon: const Icon(Icons.refresh, size: 20),
                onPressed: () {
                  if (_viewingFile && selectedPath.isNotEmpty) {
                    c.loadFileContent(selectedPath, forceRefresh: true);
                  } else {
                    c.loadFiles(dirPath: c.currentFilesDirPath, forceRefresh: true);
                  }
                },
              ),
            ],
          ),
          body: SafeArea(
            child: _viewingFile ? _buildFilePreview(c, p) : _buildTreeView(c, p),
          ),
        );
      },
    );
  }

  Widget _buildTreeView(PaController c, EquaxisPalette p) {
    final ov = c.filesOverview;
    final items = _flattenNodes(ov.nodes, _filterQuery);
    final dirPath = c.currentFilesDirPath;
    final segments = dirPath.isEmpty
        ? const <String>[]
        : dirPath.split('/').where((s) => s.isNotEmpty).toList();
    final rootLabel = _basename(c.currentCwd).isNotEmpty ? _basename(c.currentCwd) : '/';

    return Column(
      children: [
        Container(
          key: const Key('files_breadcrumb_bar'),
          width: double.infinity,
          padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 7),
          decoration: BoxDecoration(
            color: p.chrome,
            border: Border(bottom: BorderSide(color: p.borderSubtle)),
          ),
          child: SingleChildScrollView(
            scrollDirection: Axis.horizontal,
            child: Row(
              children: [
                _breadcrumbChip(
                  label: rootLabel,
                  active: segments.isEmpty,
                  p: p,
                  onTap: () => _enterDir(''),
                ),
                for (var i = 0; i < segments.length; i++) ...[
                  Padding(
                    padding: const EdgeInsets.symmetric(horizontal: 2),
                    child: Icon(Icons.chevron_right, size: 14, color: p.textMuted),
                  ),
                  _breadcrumbChip(
                    label: segments[i],
                    active: i == segments.length - 1,
                    p: p,
                    onTap: () => _enterDir(segments.sublist(0, i + 1).join('/')),
                  ),
                ],
              ],
            ),
          ),
        ),
        Padding(
          padding: const EdgeInsets.fromLTRB(10, 8, 10, 6),
          child: TextField(
            key: const Key('files_filter_input'),
            controller: _filterCtrl,
            onChanged: (val) => setState(() => _filterQuery = val),
            decoration: InputDecoration(
              hintText: '筛选当前目录文件或子目录…',
              isDense: true,
              prefixIcon: Icon(Icons.search, size: 18, color: p.textMuted),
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
        ),
        if (ov.error.isNotEmpty)
          Container(
            width: double.infinity,
            padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 8),
            color: p.danger.withValues(alpha: 0.12),
            child: Row(
              children: [
                Expanded(
                  child: Text(ov.error, style: TextStyle(color: p.danger, fontSize: 12)),
                ),
                TextButton(
                  onPressed: () => c.loadFiles(dirPath: dirPath, forceRefresh: true),
                  child: const Text('重试'),
                ),
              ],
            ),
          ),
        if (ov.truncated)
          Container(
            key: const Key('files_truncated_banner'),
            width: double.infinity,
            padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 6),
            color: p.warn.withValues(alpha: 0.12),
            child: Text(
              '目录条目较多，列表已按协议上限截断；可点击子目录继续懒加载',
              style: TextStyle(color: p.warn, fontSize: 11.5),
            ),
          ),
        Expanded(
          child: c.filesLoading && ov.nodes.isEmpty
              ? const Center(child: CircularProgressIndicator())
              : items.isEmpty
                  ? Center(
                      child: Text(
                        _filterQuery.trim().isNotEmpty ? '没有匹配的文件或目录' : '当前目录暂无可展示文件',
                        style: TextStyle(color: p.textMuted, fontSize: 13),
                      ),
                    )
                  : ListView.builder(
                      padding: const EdgeInsets.fromLTRB(8, 4, 8, 16),
                      itemCount: items.length,
                      itemBuilder: (context, index) {
                        final entry = items[index];
                        return _buildNodeRow(entry.node, entry.depth, p);
                      },
                    ),
        ),
      ],
    );
  }

  Widget _breadcrumbChip({
    required String label,
    required bool active,
    required EquaxisPalette p,
    required VoidCallback onTap,
  }) {
    return InkWell(
      borderRadius: BorderRadius.circular(kEquaxisCtrlRadius),
      onTap: active ? null : onTap,
      child: Container(
        padding: const EdgeInsets.symmetric(horizontal: 7, vertical: 3),
        decoration: BoxDecoration(
          color: active ? p.accent.withValues(alpha: 0.14) : p.surface,
          borderRadius: BorderRadius.circular(kEquaxisCtrlRadius),
          border: Border.all(color: active ? p.accent : p.borderSubtle),
        ),
        child: Text(
          label,
          style: TextStyle(
            fontSize: 12,
            fontWeight: active ? FontWeight.w600 : FontWeight.w400,
            color: active ? p.accent : p.textPrimary,
          ),
        ),
      ),
    );
  }

  Widget _buildNodeRow(PaRemoteFileNode node, int depth, EquaxisPalette p) {
    final isFiltering = _filterQuery.trim().isNotEmpty;
    final leftIndent = isFiltering ? 8.0 : (8.0 + depth * 16.0);
    final isExpanded = _expandedDirs.contains(node.relPath);
    final hasLoadedChildren = node.isDir && node.children != null;

    return Container(
      margin: const EdgeInsets.symmetric(vertical: 1.5),
      decoration: BoxDecoration(
        color: p.surface.withValues(alpha: 0.55),
        borderRadius: BorderRadius.circular(kEquaxisCtrlRadius),
        border: Border.all(color: p.borderSubtle),
      ),
      child: InkWell(
        borderRadius: BorderRadius.circular(kEquaxisCtrlRadius),
        onTap: () {
          if (node.isDir) {
            if (hasLoadedChildren && !isFiltering) {
              setState(() {
                if (isExpanded) {
                  _expandedDirs.remove(node.relPath);
                } else {
                  _expandedDirs.add(node.relPath);
                }
              });
            } else {
              _enterDir(node.relPath);
            }
          } else {
            _openFile(node.relPath);
          }
        },
        child: Padding(
          padding: EdgeInsets.fromLTRB(leftIndent, 8, 8, 8),
          child: Row(
            children: [
              if (node.isDir) ...[
                Icon(
                  hasLoadedChildren && !isFiltering
                      ? (isExpanded ? Icons.expand_more : Icons.chevron_right)
                      : Icons.folder_outlined,
                  size: 18,
                  color: p.accent,
                ),
                if (hasLoadedChildren && !isFiltering) ...[
                  const SizedBox(width: 4),
                  Icon(
                    isExpanded ? Icons.folder_open_outlined : Icons.folder_outlined,
                    size: 16,
                    color: p.accent,
                  ),
                ],
              ] else
                Icon(_iconForFile(node.name), size: 17, color: p.textSecondary),
              const SizedBox(width: 8),
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Text(
                      node.name,
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: TextStyle(
                        fontSize: 13,
                        fontFamily: 'monospace',
                        fontWeight: node.isDir ? FontWeight.w600 : FontWeight.w400,
                        color: p.textPrimary,
                      ),
                    ),
                    if (isFiltering && node.relPath != node.name)
                      Text(
                        node.relPath,
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                        style: TextStyle(fontSize: 10.5, color: p.textMuted),
                      ),
                  ],
                ),
              ),
              if (node.isFile && node.size != null) ...[
                const SizedBox(width: 6),
                Text(
                  _formatBytes(node.size),
                  style: TextStyle(
                    fontSize: 11,
                    color: p.textMuted,
                    fontFeatures: const [FontFeature.tabularFigures()],
                  ),
                ),
              ],
              if (node.isDir)
                IconButton(
                  tooltip: '进入目录 ${node.name}',
                  visualDensity: VisualDensity.compact,
                  constraints: const BoxConstraints(minWidth: 32, minHeight: 32),
                  padding: EdgeInsets.zero,
                  icon: Icon(Icons.subdirectory_arrow_right, size: 17, color: p.textMuted),
                  onPressed: () => _enterDir(node.relPath),
                ),
            ],
          ),
        ),
      ),
    );
  }

  Widget _buildFilePreview(PaController c, EquaxisPalette p) {
    final file = c.fileContent;
    final relPath = file.relPath.isNotEmpty ? file.relPath : c.selectedFilePath;
    final canCopyContent = file.hasFile && !file.binary && file.content.isNotEmpty;

    return Column(
      children: [
        Container(
          width: double.infinity,
          padding: const EdgeInsets.fromLTRB(12, 8, 12, 8),
          decoration: BoxDecoration(
            color: p.chrome,
            border: Border(bottom: BorderSide(color: p.borderSubtle)),
          ),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Row(
                children: [
                  Expanded(
                    child: Text(
                      relPath,
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: TextStyle(
                        fontSize: 12,
                        fontFamily: 'monospace',
                        color: p.textPrimary,
                      ),
                    ),
                  ),
                  if (file.hasFile) ...[
                    const SizedBox(width: 8),
                    Text(
                      file.binary
                          ? _formatBytes(file.bytes)
                          : '${file.lines} 行 · ${_formatBytes(file.bytes)}',
                      style: TextStyle(
                        fontSize: 11,
                        color: p.textMuted,
                        fontFeatures: const [FontFeature.tabularFigures()],
                      ),
                    ),
                  ],
                ],
              ),
              const SizedBox(height: 8),
              SingleChildScrollView(
                scrollDirection: Axis.horizontal,
                child: Row(
                  children: [
                    OutlinedButton.icon(
                      key: const Key('file_copy_path_btn'),
                      style: _compactActionStyle(p),
                      onPressed: relPath.isEmpty
                          ? null
                          : () => unawaited(_copyToClipboard(relPath, '已复制路径: $relPath')),
                      icon: const Icon(Icons.link, size: 15),
                      label: const Text('复制路径', style: TextStyle(fontSize: 12)),
                    ),
                    const SizedBox(width: 8),
                    OutlinedButton.icon(
                      key: const Key('file_copy_content_btn'),
                      style: _compactActionStyle(p),
                      onPressed: canCopyContent
                          ? () => unawaited(_copyToClipboard(file.content, '已复制文件内容'))
                          : null,
                      icon: const Icon(Icons.copy_outlined, size: 15),
                      label: const Text('复制内容', style: TextStyle(fontSize: 12)),
                    ),
                    const SizedBox(width: 8),
                    FilledButton.icon(
                      key: const Key('file_quote_chat_btn'),
                      style: FilledButton.styleFrom(
                        backgroundColor: p.accent,
                        foregroundColor: p.accentInk,
                        visualDensity: VisualDensity.compact,
                        padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 6),
                        shape: RoundedRectangleBorder(
                          borderRadius: BorderRadius.circular(kEquaxisCtrlRadius),
                        ),
                      ),
                      onPressed: relPath.isEmpty ? null : () => unawaited(_quoteToChat(relPath)),
                      icon: const Icon(Icons.alternate_email, size: 15),
                      label: const Text('引用到对话', style: TextStyle(fontSize: 12)),
                    ),
                  ],
                ),
              ),
            ],
          ),
        ),
        if (file.truncated)
          Container(
            key: const Key('file_truncated_banner'),
            width: double.infinity,
            padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 6),
            color: p.warn.withValues(alpha: 0.14),
            child: Text(
              file.binary
                  ? '媒体/二进制文件超过 350 KiB 传输预算，已省略正文数据'
                  : '文件超过 256 KiB 预算，当前展示前 256 KiB 只读内容',
              style: TextStyle(fontSize: 11.5, color: p.warn),
            ),
          ),
        Expanded(
          child: Container(
            width: double.infinity,
            color: p.input,
            child: _buildPreviewBody(c, file, relPath, p),
          ),
        ),
      ],
    );
  }

  ButtonStyle _compactActionStyle(EquaxisPalette p) {
    return OutlinedButton.styleFrom(
      visualDensity: VisualDensity.compact,
      padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 6),
      side: BorderSide(color: p.borderStrong),
      shape: RoundedRectangleBorder(
        borderRadius: BorderRadius.circular(kEquaxisCtrlRadius),
      ),
    );
  }

  Widget _buildPreviewBody(
    PaController c,
    PaRemoteFileReadState file,
    String relPath,
    EquaxisPalette p,
  ) {
    if (file.loading) {
      return const Center(child: CircularProgressIndicator());
    }
    if (file.error.isNotEmpty) {
      return Center(
        child: Padding(
          padding: const EdgeInsets.all(20),
          child: Column(
            mainAxisSize: MainAxisSize.min,
            children: [
              Text(
                file.error,
                textAlign: TextAlign.center,
                style: TextStyle(color: p.danger, fontSize: 13),
              ),
              const SizedBox(height: 10),
              OutlinedButton(
                onPressed: relPath.isEmpty
                    ? null
                    : () => c.loadFileContent(relPath, forceRefresh: true),
                child: const Text('重试'),
              ),
            ],
          ),
        ),
      );
    }
    if (!file.hasFile) {
      return Center(
        child: Text('请先选择要查看的文件', style: TextStyle(color: p.textMuted)),
      );
    }

    final imageBytes = _previewCache.resolveImageBytes(file);
    if (imageBytes != null) {
      return InteractiveViewer(
        minScale: 0.5,
        maxScale: 4.0,
        child: Center(
          child: Padding(
            padding: const EdgeInsets.all(12),
            child: Image.memory(
              imageBytes,
              key: const Key('file_image_preview'),
              fit: BoxFit.contain,
              errorBuilder: (context, error, stackTrace) => _buildBinaryMetaCard(file, p),
            ),
          ),
        ),
      );
    }

    if (file.binary || file.mediaKind != null) {
      return _buildBinaryMetaCard(file, p);
    }

    final layout = _previewCache.resolveCodeLayout(file);
    final lines = layout.lines;
    final gutterWidth = layout.gutterWidth;
    final maxChars = layout.maxChars;

    return LayoutBuilder(
      builder: (context, constraints) {
        final minViewportWidth =
            constraints.maxWidth.isFinite ? constraints.maxWidth : 360.0;
        final maxViewportWidth = math.max(minViewportWidth, kMaxCodeViewportWidth);
        final contentWidth = math
            .max(minViewportWidth, gutterWidth + maxChars * 7.8 + 32.0)
            .clamp(minViewportWidth, maxViewportWidth);
        return SingleChildScrollView(
          scrollDirection: Axis.horizontal,
          child: SizedBox(
            width: contentWidth,
            height: constraints.maxHeight,
            child: ListView.builder(
              key: const Key('file_code_list'),
              padding: const EdgeInsets.symmetric(vertical: 8),
              itemCount: lines.length,
              itemBuilder: (context, idx) {
                final lineNo = idx + 1;
                final text = lines[idx];
                return Row(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Container(
                      width: gutterWidth,
                      padding: const EdgeInsets.only(right: 8, top: 1, bottom: 1),
                      decoration: BoxDecoration(
                        border: Border(right: BorderSide(color: p.borderSubtle)),
                      ),
                      child: Text(
                        '$lineNo',
                        textAlign: TextAlign.right,
                        style: TextStyle(
                          fontSize: 11.5,
                          height: 1.55,
                          fontFamily: 'monospace',
                          color: p.textMuted,
                          fontFeatures: const [FontFeature.tabularFigures()],
                        ),
                      ),
                    ),
                    Expanded(
                      child: Padding(
                        padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 1),
                        child: Text(
                          text.isEmpty ? ' ' : text,
                          style: TextStyle(
                            fontSize: 12,
                            height: 1.55,
                            fontFamily: 'monospace',
                            color: p.textProse,
                          ),
                        ),
                      ),
                    ),
                  ],
                );
              },
            ),
          ),
        );
      },
    );
  }

  Widget _buildBinaryMetaCard(PaRemoteFileReadState file, EquaxisPalette p) {
    final IconData icon;
    switch (file.mediaKind) {
      case 'image':
        icon = Icons.image_outlined;
      case 'pdf':
        icon = Icons.picture_as_pdf_outlined;
      case 'audio':
        icon = Icons.audiotrack_outlined;
      case 'video':
        icon = Icons.videocam_outlined;
      default:
        icon = Icons.insert_drive_file_outlined;
    }
    return Center(
      child: Padding(
        padding: const EdgeInsets.all(20),
        child: Container(
          key: const Key('file_binary_meta_card'),
          constraints: const BoxConstraints(maxWidth: 360),
          padding: const EdgeInsets.all(16),
          decoration: BoxDecoration(
            color: p.surface,
            borderRadius: BorderRadius.circular(kEquaxisCardRadius),
            border: Border.all(color: p.borderSubtle),
          ),
          child: Column(
            mainAxisSize: MainAxisSize.min,
            children: [
              Icon(icon, size: 36, color: p.accent),
              const SizedBox(height: 10),
              Text(
                _basename(file.relPath),
                textAlign: TextAlign.center,
                style: TextStyle(
                  fontSize: 14.5,
                  fontWeight: FontWeight.w600,
                  color: p.textStrong,
                ),
              ),
              const SizedBox(height: 6),
              Text(
                '${file.mimeType ?? '二进制文件'} · ${_formatBytes(file.bytes)}',
                style: TextStyle(
                  fontSize: 12,
                  color: p.textMuted,
                  fontFeatures: const [FontFeature.tabularFigures()],
                ),
              ),
              const SizedBox(height: 10),
              Text(
                '移动端暂不直接渲染该二进制/媒体内容，可点击「引用到对话」交由桌面端节点读取处理。',
                textAlign: TextAlign.center,
                style: TextStyle(fontSize: 12, height: 1.5, color: p.textSecondary),
              ),
            ],
          ),
        ),
      ),
    );
  }

  IconData _iconForFile(String name) {
    final lower = name.toLowerCase();
    if (lower.endsWith('.png') ||
        lower.endsWith('.jpg') ||
        lower.endsWith('.jpeg') ||
        lower.endsWith('.webp') ||
        lower.endsWith('.gif')) {
      return Icons.image_outlined;
    }
    if (lower.endsWith('.md') || lower.endsWith('.txt')) {
      return Icons.article_outlined;
    }
    if (lower.endsWith('.json') || lower.endsWith('.yaml') || lower.endsWith('.yml')) {
      return Icons.data_object;
    }
    return Icons.description_outlined;
  }
}
