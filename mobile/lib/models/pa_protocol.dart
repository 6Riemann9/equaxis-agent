// PA 协议 v2 与可靠投递 / 配对模型（对齐 src/pa-relay/protocol.mjs 与 desktop/src/shared/protocol/pa.ts）

String _str(dynamic v, [String fallback = '']) => v == null ? fallback : v.toString();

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
    return PaNodeInfo(
      nodeId: nodeId,
      name: _str(json['name'], nodeId),
      platform: _str(json['platform']),
      online: _bool(json['online']),
      runningCount: _int(json['runningCount']),
      pendingApprovalCount: _int(json['pendingApprovalCount']),
      projects: _list(json['projects']).map((e) => PaNodeProject.fromJson(_map(e))).toList(),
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
