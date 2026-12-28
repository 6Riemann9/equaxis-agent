import 'package:flutter/foundation.dart';

// PA 协议 v2 与可靠投递 / 配对 / 远端只读文件模型（对齐 src/pa-relay/protocol.mjs 与 desktop/src/shared/protocol/pa.ts）

const int kMaxRemoteFileTreeDepth = 8;
const int kMaxRemoteFileTreeNodes = 2000;
const Set<String> kAllowedRemoteMediaKinds = {'image', 'pdf', 'audio', 'video'};

/// 与 packages/protocol/permission.mjs 严格对齐的 7 档权限模式
const Set<String> kValidPermissionModes = {
  'default',
  'acceptEdits',
  'plan',
  'auto',
  'dontAsk',
  'bypass',
  'zen',
};

/// 归一化远端下发的权限模式，未知值安全回退为 default 防止下拉框崩溃
String normalizePermissionMode(String? raw) {
  final clean = raw?.trim() ?? '';
  return kValidPermissionModes.contains(clean) ? clean : 'default';
}

/// 规范化跨平台工作区路径比较键（统一正斜杠、去除末尾多余斜杠、大小写不敏感匹配 Windows 路径）
String normalizeWorkspacePathKey(String raw) {
  var s = raw.trim().replaceAll('\\', '/');
  if (s.isEmpty) return '';
  while (s.length > 1 && s.endsWith('/')) {
    if (s.length == 3 && s[1] == ':') break;
    s = s.substring(0, s.length - 1);
  }
  return s.toLowerCase();
}

String _str(dynamic v, [String fallback = '']) => v == null ? fallback : v.toString();

String _strictStr(dynamic v, [String fallback = '']) => v is String ? v : fallback;

int _strictNonNegInt(dynamic v, [int fallback = 0]) {
  if (v is int) return v >= 0 ? v : fallback;
  if (v is double && v.isFinite) {
    final n = v.toInt();
    return n >= 0 ? n : fallback;
  }
  return fallback;
}

int? _strictNullableNonNegInt(dynamic v) {
  if (v is int) return v >= 0 ? v : null;
  if (v is double && v.isFinite) {
    final n = v.toInt();
    return n >= 0 ? n : null;
  }
  return null;
}

bool _strictBool(dynamic v, [bool fallback = false]) => v is bool ? v : fallback;

int _int(dynamic v, [int fallback = 0]) {
  if (v is int) return v;
  if (v is num) return v.toInt();
  return int.tryParse(_str(v)) ?? fallback;
}

bool _bool(dynamic v, [bool fallback = false]) {
  if (v is bool) return v;
  if (v is String) {
    if (v == 'true') return true;
    if (v == 'false') return false;
  }
  return fallback;
}

Map<String, dynamic> _map(dynamic v) =>
    v is Map ? v.map((k, val) => MapEntry(k.toString(), val)) : <String, dynamic>{};

List<dynamic> _list(dynamic v) => v is List ? v : const [];

class PaNodeProject {
  const PaNodeProject({required this.name, required this.path});
  final String name;
  final String path;

  factory PaNodeProject.fromJson(Map<String, dynamic> json) => PaNodeProject(
        name: _str(json['name']),
        path: _str(json['path']),
      );
}

class PaWarmPoolStatus {
  const PaWarmPoolStatus({
    required this.ready,
    required this.warming,
    required this.hits,
    required this.misses,
    this.cwd,
    this.warmDurationMs,
  });

  final bool ready;
  final bool warming;
  final int hits;
  final int misses;
  final String? cwd;
  final int? warmDurationMs;

  factory PaWarmPoolStatus.fromJson(Map<String, dynamic> json) => PaWarmPoolStatus(
        ready: _bool(json['ready']),
        warming: _bool(json['warming']),
        hits: _int(json['hits']),
        misses: _int(json['misses']),
        cwd: json['cwd']?.toString(),
        warmDurationMs: json['warmDurationMs'] != null ? _int(json['warmDurationMs']) : null,
      );
}

class PaNodeSessionSnapshot {
  const PaNodeSessionSnapshot({
    required this.sessionId,
    required this.cwd,
    required this.status,
    required this.isRunning,
    required this.pendingApprovalCount,
    this.sessionFile = '',
    this.permissionMode = 'default',
    this.modelLabel = '',
    this.startedAt = '',
  });

  final String sessionId;
  final String cwd;
  final String status;
  final bool isRunning;
  final int pendingApprovalCount;
  final String sessionFile;
  final String permissionMode;
  final String modelLabel;
  final String startedAt;

  factory PaNodeSessionSnapshot.fromJson(Map<String, dynamic> json) => PaNodeSessionSnapshot(
        sessionId: _str(json['sessionId']),
        cwd: _str(json['cwd']),
        status: _str(json['status'], 'idle'),
        isRunning: _bool(json['isRunning']),
        pendingApprovalCount: _int(json['pendingApprovalCount']),
        sessionFile: _str(json['sessionFile']),
        permissionMode: _str(json['permissionMode'], 'default'),
        modelLabel: _str(json['modelLabel']),
        startedAt: _str(json['startedAt']),
      );
}

class PaApprovalItem {
  const PaApprovalItem({
    required this.id,
    required this.sessionId,
    required this.toolName,
    required this.risk,
    required this.summary,
    this.nodeId = '',
    this.cwd = '',
    this.reason = '',
    this.interactionKind = '',
    this.options = const [],
    this.dialogMethod = '',
    this.placeholder = '',
  });

  final String id;
  final String sessionId;
  final String toolName;
  final String risk;
  final String summary;
  final String nodeId;
  final String cwd;
  final String reason;
  final String interactionKind;
  final List<String> options;
  final String dialogMethod;
  final String placeholder;

  bool get isAskUser => interactionKind == 'ask_user' || toolName == 'ask_user';

  factory PaApprovalItem.fromJson(
    Map<String, dynamic> json, {
    String fallbackNodeId = '',
  }) =>
      PaApprovalItem(
        id: _str(json['id']),
        sessionId: _str(json['sessionId']),
        toolName: _str(json['toolName'], 'tool'),
        risk: _str(json['risk'], 'medium'),
        summary: _str(json['summary']),
        nodeId: _str(json['nodeId'], fallbackNodeId),
        cwd: _str(json['cwd']),
        reason: _str(json['reason']),
        interactionKind: _str(json['interactionKind']),
        options: _list(json['options']).map((e) => _str(e)).toList(),
        dialogMethod: _str(json['dialogMethod']),
        placeholder: _str(json['placeholder']),
      );
}

class PaNodeInfo {
  const PaNodeInfo({
    required this.nodeId,
    required this.name,
    required this.platform,
    required this.online,
    required this.runningCount,
    required this.pendingApprovalCount,
    required this.projects,
    required this.sessions,
    required this.pendingApprovals,
    required this.warmPool,
    required this.capabilities,
  });

  final String nodeId;
  final String name;
  final String platform;
  final bool online;
  final int runningCount;
  final int pendingApprovalCount;
  final List<PaNodeProject> projects;
  final List<PaNodeSessionSnapshot> sessions;
  final List<PaApprovalItem> pendingApprovals;
  final PaWarmPoolStatus warmPool;
  final List<String> capabilities;

  bool hasCapability(String cap) => capabilities.contains(cap);

  factory PaNodeInfo.fromJson(Map<String, dynamic> json) {
    final wpRaw = _map(json['warmPool']);
    final nodeId = _str(json['nodeId']);
    final seenPaths = <String>{};
    final projects = <PaNodeProject>[];
    for (final e in _list(json['projects'])) {
      final proj = PaNodeProject.fromJson(_map(e));
      final normKey = normalizeWorkspacePathKey(proj.path);
      if (normKey.isEmpty || !seenPaths.add(normKey)) continue;
      projects.add(proj);
    }
    return PaNodeInfo(
      nodeId: nodeId,
      name: _str(json['name'], nodeId),
      platform: _str(json['platform']),
      online: _bool(json['online']),
      runningCount: _int(json['runningCount']),
      pendingApprovalCount: _int(json['pendingApprovalCount']),
      projects: projects,
      sessions: _list(json['sessions']).map((e) => PaNodeSessionSnapshot.fromJson(_map(e))).toList(),
      pendingApprovals: _list(json['pendingApprovals'])
          .map((e) => PaApprovalItem.fromJson(_map(e), fallbackNodeId: nodeId))
          .toList(),
      warmPool: PaWarmPoolStatus.fromJson(wpRaw),
      capabilities: _list(json['capabilities']).map((e) => _str(e)).toList(),
    );
  }
}

class PaOfflineQueueItem {
  const PaOfflineQueueItem({
    required this.id,
    required this.nodeId,
    required this.action,
    required this.status,
    required this.prompt,
    required this.queuedAt,
  });

  final String id;
  final String nodeId;
  final String action;
  final String status;
  final String prompt;
  final String queuedAt;

  factory PaOfflineQueueItem.fromJson(Map<String, dynamic> json) {
    final payload = _map(json['payload']);
    return PaOfflineQueueItem(
      id: _str(json['id']),
      nodeId: _str(json['nodeId']),
      action: _str(json['action'], 'dispatch_task'),
      status: _str(json['status'], 'queued'),
      prompt: _str(payload['prompt'], _str(payload['message'])),
      queuedAt: _str(json['queuedAt']),
    );
  }
}

class PaFleetState {
  const PaFleetState({this.nodes = const [], this.offlineQueue = const []});
  final List<PaNodeInfo> nodes;
  final List<PaOfflineQueueItem> offlineQueue;

  factory PaFleetState.fromJson(Map<String, dynamic> json) => PaFleetState(
        nodes: _list(json['nodes']).map((e) => PaNodeInfo.fromJson(_map(e))).toList(),
        offlineQueue:
            _list(json['offlineQueue']).map((e) => PaOfflineQueueItem.fromJson(_map(e))).toList(),
      );
}

class PaSessionSummary {
  const PaSessionSummary({
    required this.sessionId,
    required this.sessionFile,
    required this.cwd,
    required this.title,
    required this.preview,
    required this.updatedAt,
    required this.isRunning,
    required this.status,
    required this.pendingApprovalCount,
    this.modelLabel = '',
    this.permissionMode = 'default',
  });

  final String sessionId;
  final String sessionFile;
  final String cwd;
  final String title;
  final String preview;
  final String updatedAt;
  final bool isRunning;
  final String status;
  final int pendingApprovalCount;
  final String modelLabel;
  final String permissionMode;

  PaSessionSummary copyWith({
    bool? isRunning,
    String? status,
    int? pendingApprovalCount,
    String? modelLabel,
    String? permissionMode,
  }) =>
      PaSessionSummary(
        sessionId: sessionId,
        sessionFile: sessionFile,
        cwd: cwd,
        title: title,
        preview: preview,
        updatedAt: updatedAt,
        isRunning: isRunning ?? this.isRunning,
        status: status ?? this.status,
        pendingApprovalCount: pendingApprovalCount ?? this.pendingApprovalCount,
        modelLabel: modelLabel ?? this.modelLabel,
        permissionMode: permissionMode ?? this.permissionMode,
      );

  factory PaSessionSummary.fromJson(Map<String, dynamic> json) => PaSessionSummary(
        sessionId: _str(json['sessionId']),
        sessionFile: _str(json['sessionFile']),
        cwd: _str(json['cwd']),
        title: _str(json['title'], _str(json['sessionId'])),
        preview: _str(json['preview']),
        updatedAt: _str(json['updatedAt'], _str(json['startedAt'])),
        isRunning: _bool(json['isRunning']),
        status: _str(json['status'], 'idle'),
        pendingApprovalCount: _int(json['pendingApprovalCount']),
        modelLabel: _str(json['modelLabel']),
        permissionMode: _str(json['permissionMode'], 'default'),
      );
}

class PaModelDescriptor {
  const PaModelDescriptor({
    required this.provider,
    required this.id,
    required this.name,
    required this.configured,
  });

  final String provider;
  final String id;
  final String name;
  final bool configured;

  String get key => '$provider::$id';

  factory PaModelDescriptor.fromJson(Map<String, dynamic> json) => PaModelDescriptor(
        provider: _str(json['provider']),
        id: _str(json['id']),
        name: _str(json['name'], _str(json['id'])),
        configured: _bool(json['configured']),
      );
}

class PaToolExecution {
  PaToolExecution({
    required this.id,
    required this.name,
    required this.argsSummary,
    required this.status,
    this.output = '',
    this.durationMs,
    this.diffAdded,
    this.diffRemoved,
  });

  final String id;
  final String name;
  final String argsSummary;
  String status;
  String output;
  int? durationMs;
  int? diffAdded;
  int? diffRemoved;

  factory PaToolExecution.fromJson(Map<String, dynamic> json, [int index = 0]) => PaToolExecution(
        id: _str(json['id'], 'ht_$index'),
        name: _str(json['name'], _str(json['toolName'], 'tool')),
        argsSummary: _str(json['argsSummary']),
        status: _str(json['status'], 'done'),
        output: _str(json['output']),
        durationMs: json['durationMs'] != null ? _int(json['durationMs']) : null,
        diffAdded: json['diffAdded'] != null ? _int(json['diffAdded']) : null,
        diffRemoved: json['diffRemoved'] != null ? _int(json['diffRemoved']) : null,
      );
}

class PaChatMessage {
  PaChatMessage({
    required this.id,
    required this.role,
    required this.text,
    this.thinking = '',
    List<PaToolExecution>? tools,
    required this.timestamp,
    this.modelLabel = '',
    this.streaming = false,
    this.aborted = false,
    this.planPending = false,
    this.isError = false,
    this.cmdId = '',
    this.retryCmdId = '',
  }) : tools = tools ?? [];

  final String id;
  final String role;
  String text;
  String thinking;
  final List<PaToolExecution> tools;
  final int timestamp;
  String modelLabel;
  bool streaming;
  bool aborted;
  bool planPending;
  bool isError;
  final String cmdId;
  final String retryCmdId;

  Map<String, dynamic> toJson() => {
        'id': id,
        'role': role,
        'text': text,
        'thinking': thinking,
        'timestamp': timestamp,
        'modelLabel': modelLabel,
        'aborted': aborted,
        'planPending': planPending,
        'isError': isError,
        if (cmdId.isNotEmpty) 'cmdId': cmdId,
      };

  factory PaChatMessage.fromJson(Map<String, dynamic> json) => PaChatMessage(
        id: _str(json['id'], 'hm_${DateTime.now().microsecondsSinceEpoch}'),
        role: _str(json['role'], 'assistant'),
        text: _str(json['text']),
        thinking: _str(json['thinking']),
        tools: _list(json['tools'])
            .asMap()
            .entries
            .map((e) => PaToolExecution.fromJson(_map(e.value), e.key))
            .toList(),
        timestamp: _int(json['timestamp'], DateTime.now().millisecondsSinceEpoch),
        modelLabel: _str(json['modelLabel']),
        aborted: _bool(json['aborted']),
        planPending: _bool(json['planPending']),
        isError: _bool(json['isError']),
        cmdId: _str(json['cmdId']),
      );
}

class PaOutboxItem {
  PaOutboxItem({
    required this.cmdId,
    required this.nodeId,
    required this.cwd,
    required this.sessionId,
    required this.sessionFile,
    required this.prompt,
    required this.permissionMode,
    this.modelKey = '',
    this.streamingBehavior = '',
    required this.userMsgId,
    this.stage = 'sending',
    this.error = '',
    this.turnId = '',
    required this.createdAt,
  });

  final String cmdId;
  final String nodeId;
  final String cwd;
  String sessionId;
  String sessionFile;
  final String prompt;
  final String permissionMode;
  final String modelKey;
  final String streamingBehavior;
  final String userMsgId;
  String stage;
  String error;
  String turnId;
  final int createdAt;

  Map<String, dynamic> toPayload() {
    final p = <String, dynamic>{
      'prompt': prompt,
      'cwd': cwd,
      'permissionMode': permissionMode,
      if (sessionId.isNotEmpty) 'sessionId': sessionId,
      if (sessionFile.isNotEmpty) 'sessionFile': sessionFile,
      if (streamingBehavior.isNotEmpty) 'streamingBehavior': streamingBehavior,
    };
    if (modelKey.contains('::')) {
      final idx = modelKey.indexOf('::');
      p['model'] = {
        'provider': modelKey.substring(0, idx),
        'modelId': modelKey.substring(idx + 2),
      };
    }
    return p;
  }

  Map<String, dynamic> toJson() => {
        'cmdId': cmdId,
        'nodeId': nodeId,
        'cwd': cwd,
        'sessionId': sessionId,
        'sessionFile': sessionFile,
        'prompt': prompt,
        'permissionMode': permissionMode,
        'modelKey': modelKey,
        'streamingBehavior': streamingBehavior,
        'userMsgId': userMsgId,
        'stage': stage,
        'error': error,
        'turnId': turnId,
        'createdAt': createdAt,
      };

  factory PaOutboxItem.fromJson(Map<String, dynamic> json) => PaOutboxItem(
        cmdId: _str(json['cmdId']),
        nodeId: _str(json['nodeId']),
        cwd: _str(json['cwd']),
        sessionId: _str(json['sessionId']),
        sessionFile: _str(json['sessionFile']),
        prompt: _str(json['prompt']),
        permissionMode: _str(json['permissionMode'], 'default'),
        modelKey: _str(json['modelKey']),
        streamingBehavior: _str(json['streamingBehavior']),
        userMsgId: _str(json['userMsgId']),
        stage: _str(json['stage'], 'sending'),
        error: _str(json['error']),
        turnId: _str(json['turnId']),
        createdAt: _int(json['createdAt'], DateTime.now().millisecondsSinceEpoch),
      );
}

class PaStreamEvent {
  const PaStreamEvent({
    required this.type,
    required this.sessionId,
    required this.streamId,
    required this.seq,
    required this.turnId,
    required this.messageId,
    required this.delta,
    required this.raw,
  });

  final String type;
  final String sessionId;
  final String streamId;
  final int? seq;
  final String turnId;
  final String messageId;
  final String delta;
  final Map<String, dynamic> raw;

  factory PaStreamEvent.fromJson(Map<String, dynamic> json) => PaStreamEvent(
        type: _str(json['type']),
        sessionId: _str(json['sessionId']),
        streamId: _str(json['streamId']),
        seq: json['seq'] != null ? _int(json['seq']) : null,
        turnId: _str(json['turnId']),
        messageId: _str(json['messageId']),
        delta: _str(json['delta']),
        raw: json,
      );
}

class PaDiffFileEntry {
  const PaDiffFileEntry({
    required this.path,
    required this.status,
    required this.added,
    required this.removed,
  });

  final String path;
  final String status;
  final int added;
  final int removed;

  factory PaDiffFileEntry.fromJson(Map<String, dynamic> json) => PaDiffFileEntry(
        path: _str(json['path']),
        status: _str(json['status'], 'M'),
        added: _int(json['added']),
        removed: _int(json['removed']),
      );
}

class PaDiffOverview {
  const PaDiffOverview({
    required this.ok,
    required this.cwd,
    required this.branch,
    required this.files,
    this.error = '',
  });

  final bool ok;
  final String cwd;
  final String branch;
  final List<PaDiffFileEntry> files;
  final String error;

  factory PaDiffOverview.fromJson(Map<String, dynamic> json) => PaDiffOverview(
        ok: _bool(json['ok'], true),
        cwd: _str(json['cwd']),
        branch: _str(json['branch']),
        files: _list(json['files']).map((e) => PaDiffFileEntry.fromJson(_map(e))).toList(),
        error: _str(json['error']),
      );
}

class _FileTreeParseBudget {
  _FileTreeParseBudget({required this.maxDepth, required this.maxNodes});
  final int maxDepth;
  final int maxNodes;
  int visitedNodes = 0;
  bool truncated = false;
}

/// 远端工作区文件树节点（显式白名单逐字段校验，内置深度与总节点数防畸形保护）
@immutable
class PaRemoteFileNode {
  const PaRemoteFileNode({
    required this.name,
    required this.relPath,
    required this.kind,
    this.size,
    this.children,
  });

  final String name;
  final String relPath;
  final String kind;
  final int? size;
  final List<PaRemoteFileNode>? children;

  bool get isDir => kind == 'dir';
  bool get isFile => kind == 'file';

  static PaRemoteFileNode? tryFromJson(
    dynamic raw, {
    int depth = 0,
    int maxDepth = kMaxRemoteFileTreeDepth,
    int maxNodes = kMaxRemoteFileTreeNodes,
  }) {
    final budget = _FileTreeParseBudget(maxDepth: maxDepth, maxNodes: maxNodes);
    return _parseNode(raw, depth: depth, budget: budget);
  }

  static PaRemoteFileNode? _parseNode(
    dynamic raw, {
    required int depth,
    required _FileTreeParseBudget budget,
  }) {
    if (raw is! Map) return null;
    if (budget.visitedNodes >= budget.maxNodes) {
      budget.truncated = true;
      return null;
    }

    final name = _strictStr(raw['name']).trim();
    final relPath = _strictStr(raw['relPath']).trim().replaceAll('\\', '/');
    final kind = _strictStr(raw['kind']);
    if (name.isEmpty ||
        relPath.isEmpty ||
        name.contains('\u0000') ||
        relPath.contains('\u0000')) {
      return null;
    }
    if (kind != 'dir' && kind != 'file') return null;

    budget.visitedNodes += 1;

    if (kind == 'file') {
      return PaRemoteFileNode(
        name: name,
        relPath: relPath,
        kind: 'file',
        size: _strictNullableNonNegInt(raw['size']),
      );
    }

    List<PaRemoteFileNode>? parsedChildren;
    final rawChildren = raw['children'];
    if (rawChildren is List) {
      if (depth >= budget.maxDepth) {
        budget.truncated = true;
        parsedChildren = null;
      } else {
        final items = <PaRemoteFileNode>[];
        for (final entry in rawChildren) {
          if (budget.visitedNodes >= budget.maxNodes) {
            budget.truncated = true;
            break;
          }
          final child = _parseNode(entry, depth: depth + 1, budget: budget);
          if (child != null) items.add(child);
        }
        parsedChildren = List<PaRemoteFileNode>.unmodifiable(items);
      }
    }

    return PaRemoteFileNode(
      name: name,
      relPath: relPath,
      kind: 'dir',
      children: parsedChildren,
    );
  }

  factory PaRemoteFileNode.fromJson(
    Map<String, dynamic> json, {
    int depth = 0,
    int maxDepth = kMaxRemoteFileTreeDepth,
  }) {
    final parsed = tryFromJson(json, depth: depth, maxDepth: maxDepth);
    if (parsed != null) return parsed;
    throw const FormatException('Invalid PaRemoteFileNode payload');
  }
}

/// 远端工作区目录树查询结果（对齐 desktop/src/main/pa-fleet/node-files.ts list_files）
@immutable
class PaRemoteFilesOverview {
  const PaRemoteFilesOverview({
    required this.ok,
    required this.root,
    required this.dirPath,
    required this.nodes,
    this.truncated = false,
    this.error = '',
  });

  final bool ok;
  final String root;
  final String dirPath;
  final List<PaRemoteFileNode> nodes;
  final bool truncated;
  final String error;

  factory PaRemoteFilesOverview.fromJson(
    Map<String, dynamic> json, {
    int maxDepth = kMaxRemoteFileTreeDepth,
    int maxNodes = kMaxRemoteFileTreeNodes,
  }) {
    final error = _strictStr(json['error']);
    final ok = _strictBool(json['ok'], error.isEmpty);
    final root = _strictStr(json['root']);
    final dirPath = _strictStr(json['dirPath'])
        .trim()
        .replaceAll('\\', '/')
        .replaceAll(RegExp(r'^/+|/+$'), '');
    final rawNodes = json['nodes'];
    final budget = _FileTreeParseBudget(maxDepth: maxDepth, maxNodes: maxNodes);
    final parsedNodes = <PaRemoteFileNode>[];
    if (rawNodes is List) {
      for (final entry in rawNodes) {
        if (budget.visitedNodes >= budget.maxNodes) {
          budget.truncated = true;
          break;
        }
        final node = PaRemoteFileNode._parseNode(entry, depth: 0, budget: budget);
        if (node != null) parsedNodes.add(node);
      }
    }
    final truncated = _strictBool(json['truncated']) || budget.truncated;
    return PaRemoteFilesOverview(
      ok: ok,
      root: root,
      dirPath: dirPath,
      nodes: List<PaRemoteFileNode>.unmodifiable(parsedNodes),
      truncated: truncated,
      error: error,
    );
  }
}

/// 远端只读文件内容与加载态模型（对齐 desktop/src/main/pa-fleet/node-files.ts read_file）
@immutable
class PaRemoteFileReadState {
  const PaRemoteFileReadState({
    this.loading = false,
    this.ok = true,
    this.relPath = '',
    this.content = '',
    this.bytes = 0,
    this.lines = 0,
    this.truncated = false,
    this.binary = false,
    this.mediaKind,
    this.mimeType,
    this.dataUrl,
    this.error = '',
  });

  const PaRemoteFileReadState.empty() : this();

  const PaRemoteFileReadState.loading(String relPath)
      : this(loading: true, ok: true, relPath: relPath);

  const PaRemoteFileReadState.errorState({
    required String relPath,
    required String error,
  }) : this(loading: false, ok: false, relPath: relPath, error: error);

  final bool loading;
  final bool ok;
  final String relPath;
  final String content;
  final int bytes;
  final int lines;
  final bool truncated;
  final bool binary;
  final String? mediaKind;
  final String? mimeType;
  final String? dataUrl;
  final String error;

  bool get hasFile => !loading && ok && error.isEmpty && relPath.isNotEmpty;

  /// 安全解码图片 dataUrl；畸形或非 image MIME 一律返回 null 降级展示元信息
  Uint8List? decodeImageBytes() {
    if (mediaKind != 'image') return null;
    final raw = dataUrl;
    if (raw == null || raw.isEmpty || !raw.startsWith('data:image/')) return null;
    try {
      final uriData = UriData.parse(raw);
      if (!uriData.mimeType.toLowerCase().startsWith('image/')) return null;
      final decoded = uriData.contentAsBytes();
      return decoded.isEmpty ? null : decoded;
    } catch (_) {
      // 畸形图片 dataUrl 安全降级为空，避免解码异常导致界面崩溃
      return null;
    }
  }

  factory PaRemoteFileReadState.fromJson(
    Map<String, dynamic> json, {
    String fallbackPath = '',
    String fallbackError = '',
  }) {
    final rawError = _strictStr(json['error']);
    final ok = _strictBool(json['ok'], rawError.isEmpty);
    final rawFile = json['file'];
    if (!ok || rawFile is! Map) {
      final err = rawError.isNotEmpty
          ? rawError
          : (fallbackError.isNotEmpty ? fallbackError : '读取文件失败');
      return PaRemoteFileReadState.errorState(relPath: fallbackPath, error: err);
    }

    final fileMap = rawFile.map((k, v) => MapEntry(k.toString(), v));
    final relPath = _strictStr(fileMap['relPath'], fallbackPath)
        .trim()
        .replaceAll('\\', '/');
    final content = _strictStr(fileMap['content']);
    final bytes = _strictNonNegInt(fileMap['bytes']);
    final lines = _strictNonNegInt(fileMap['lines']);
    final truncated = _strictBool(fileMap['truncated']);
    final binary = _strictBool(fileMap['binary']);
    final rawMediaKind = _strictStr(fileMap['mediaKind']).trim().toLowerCase();
    final mediaKind = kAllowedRemoteMediaKinds.contains(rawMediaKind) ? rawMediaKind : null;
    final rawMime = _strictStr(fileMap['mimeType']).trim();
    final mimeType = rawMime.isNotEmpty ? rawMime : null;
    final rawDataUrl = _strictStr(fileMap['dataUrl']).trim();
    final dataUrl = rawDataUrl.startsWith('data:') ? rawDataUrl : null;

    return PaRemoteFileReadState(
      loading: false,
      ok: true,
      relPath: relPath,
      content: content,
      bytes: bytes,
      lines: lines,
      truncated: truncated,
      binary: binary,
      mediaKind: mediaKind,
      mimeType: mimeType,
      dataUrl: dataUrl,
      error: '',
    );
  }
}

class PaPairingTicket {
  const PaPairingTicket({
    required this.pairId,
    required this.pairCode,
    required this.pairUrl,
    required this.expiresAt,
  });

  final String pairId;
  final String pairCode;
  final String pairUrl;
  final String expiresAt;

  factory PaPairingTicket.fromJson(Map<String, dynamic> json) => PaPairingTicket(
        pairId: _str(json['pairId']),
        pairCode: _str(json['pairCode']),
        pairUrl: _str(json['pairUrl']),
        expiresAt: _str(json['expiresAt']),
      );
}

class PaPendingPairRequest {
  const PaPendingPairRequest({
    required this.pairId,
    required this.deviceId,
    required this.deviceName,
    required this.role,
    required this.verifyCode,
    required this.platform,
    required this.expiresAt,
  });

  final String pairId;
  final String deviceId;
  final String deviceName;
  final String role;
  final String verifyCode;
  final String platform;
  final String expiresAt;

  factory PaPendingPairRequest.fromJson(Map<String, dynamic> json) => PaPendingPairRequest(
        pairId: _str(json['pairId']),
        deviceId: _str(json['deviceId']),
        deviceName: _str(json['deviceName'], _str(json['deviceId'])),
        role: _str(json['role'], 'client'),
        verifyCode: _str(json['verifyCode']),
        platform: _str(json['platform']),
        expiresAt: _str(json['expiresAt']),
      );
}

class PaAuthorizedDevice {
  const PaAuthorizedDevice({
    required this.deviceId,
    required this.name,
    required this.role,
    required this.platform,
    required this.online,
    this.revokedAt,
  });

  final String deviceId;
  final String name;
  final String role;
  final String platform;
  final bool online;
  final String? revokedAt;

  factory PaAuthorizedDevice.fromJson(Map<String, dynamic> json) => PaAuthorizedDevice(
        deviceId: _str(json['deviceId']),
        name: _str(json['name'], _str(json['deviceId'])),
        role: _str(json['role'], 'client'),
        platform: _str(json['platform']),
        online: _bool(json['online']),
        revokedAt: json['revokedAt']?.toString(),
      );
}

/// 从配对二维码链接或文本提取 relay 地址、pairId 与旧版 token
({String? relayUrl, String? pairId, String? token}) parsePairInputText(String raw) {
  final trimmed = raw.trim();
  if (trimmed.isEmpty) return (relayUrl: null, pairId: null, token: null);
  final uri = Uri.tryParse(trimmed);
  if (uri != null && (uri.scheme == 'http' || uri.scheme == 'https') && uri.host.isNotEmpty) {
    final origin = '${uri.scheme}://${uri.authority}';
    final frag = uri.fragment;
    final params = frag.contains('=')
        ? Uri.splitQueryString(frag)
        : uri.queryParameters;
    return (
      relayUrl: params['relay']?.trim().isNotEmpty == true ? params['relay']!.trim() : origin,
      pairId: params['pair'] ?? params['pairId'],
      token: params['token'],
    );
  }
  if (trimmed.startsWith('pr_')) {
    return (relayUrl: null, pairId: trimmed, token: null);
  }
  return (relayUrl: null, pairId: null, token: null);
}
