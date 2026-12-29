/// 与 packages/protocol/pa-personal-sync.mjs 严格对齐的低风险离线操作白名单
const Set<String> kAllowedPersonalOfflineOpTypes = {
  'todo_create',
  'todo_complete',
  'todo_reopen',
  'reminder_create',
  'reminder_snooze',
  'reminder_ack',
  'reminder_cancel',
  'inbox_capture',
  'inbox_mark_read',
  'inbox_archive',
};

/// 高危操作显式黑名单（禁止进入离线队列或离线积压后自动执行）
const Set<String> kForbiddenPersonalOfflineOpTypes = {
  'resolve_approval',
  'approve_action',
  'send_email',
  'send_im',
  'run_shell',
  'standing_grant_create',
  'credential_write',
};

/// 严格默认拒绝校验：仅白名单低风险个人操作允许离线排队
bool isAllowedPersonalOfflineOpType(String opType) {
  final clean = opType.trim();
  if (clean.isEmpty) return false;
  if (kForbiddenPersonalOfflineOpTypes.contains(clean)) return false;
  return kAllowedPersonalOfflineOpTypes.contains(clean);
}

class PaPersonalTodo {
  const PaPersonalTodo({
    required this.id,
    required this.title,
    this.status = 'open',
    this.priority = 'normal',
    this.dueAt,
    this.tags = const [],
    required this.updatedAt,
  });

  final String id;
  final String title;
  final String status; // 'open' | 'done' | 'archived'
  final String priority;
  final String? dueAt;
  final List<String> tags;
  final String updatedAt;

  bool get isDone => status == 'done';

  PaPersonalTodo copyWith({
    String? title,
    String? status,
    String? priority,
    String? dueAt,
    List<String>? tags,
    String? updatedAt,
  }) =>
      PaPersonalTodo(
        id: id,
        title: title ?? this.title,
        status: status ?? this.status,
        priority: priority ?? this.priority,
        dueAt: dueAt ?? this.dueAt,
        tags: tags ?? this.tags,
        updatedAt: updatedAt ?? this.updatedAt,
      );

  Map<String, dynamic> toJson() => {
        'id': id,
        'title': title,
        'status': status,
        'priority': priority,
        if (dueAt != null && dueAt!.isNotEmpty) 'dueAt': dueAt,
        'tags': tags,
        'updatedAt': updatedAt,
      };

  factory PaPersonalTodo.fromJson(Map<String, dynamic> json) {
    final rawTags = json['tags'];
    return PaPersonalTodo(
      id: json['id']?.toString() ?? '',
      title: json['title']?.toString() ?? '',
      status: json['status']?.toString() ?? 'open',
      priority: json['priority']?.toString() ?? 'normal',
      dueAt: json['dueAt']?.toString(),
      tags: rawTags is List ? rawTags.map((e) => e.toString()).toList() : const [],
      updatedAt: json['updatedAt']?.toString() ?? DateTime.now().toUtc().toIso8601String(),
    );
  }
}

class PaPersonalReminder {
  const PaPersonalReminder({
    required this.id,
    required this.title,
    required this.fireAt,
    this.status = 'scheduled',
    this.notes = '',
    this.alarmScheduled = false,
    this.alarmExact = false,
  });

  final String id;
  final String title;
  final String fireAt; // ISO-8601
  final String status; // 'scheduled' | 'fired' | 'acked' | 'cancelled'
  final String notes;
  final bool alarmScheduled;
  final bool alarmExact;

  DateTime? get fireDateTime => DateTime.tryParse(fireAt);
  bool get isScheduled => status == 'scheduled';

  PaPersonalReminder copyWith({
    String? title,
    String? fireAt,
    String? status,
    String? notes,
    bool? alarmScheduled,
    bool? alarmExact,
  }) =>
      PaPersonalReminder(
        id: id,
        title: title ?? this.title,
        fireAt: fireAt ?? this.fireAt,
        status: status ?? this.status,
        notes: notes ?? this.notes,
        alarmScheduled: alarmScheduled ?? this.alarmScheduled,
        alarmExact: alarmExact ?? this.alarmExact,
      );

  Map<String, dynamic> toJson() => {
        'id': id,
        'title': title,
        'fireAt': fireAt,
        'status': status,
        if (notes.isNotEmpty) 'notes': notes,
        'alarmScheduled': alarmScheduled,
        'alarmExact': alarmExact,
      };

  factory PaPersonalReminder.fromJson(Map<String, dynamic> json) {
    final fire = json['fireAt']?.toString() ??
        json['nextRunAt']?.toString() ??
        DateTime.now().toUtc().toIso8601String();
    return PaPersonalReminder(
      id: json['id']?.toString() ?? '',
      title: json['title']?.toString() ?? '',
      fireAt: fire,
      status: json['status']?.toString() ?? 'scheduled',
      notes: json['notes']?.toString() ?? '',
      alarmScheduled: json['alarmScheduled'] == true,
      alarmExact: json['alarmExact'] == true,
    );
  }
}

class PaPersonalInboxItem {
  const PaPersonalInboxItem({
    required this.id,
    required this.title,
    this.body = '',
    this.source = 'local',
    this.priority = 'normal',
    this.status = 'unread',
    this.deepLink = '',
    required this.createdAt,
  });

  final String id;
  final String title;
  final String body;
  final String source; // 'share_intent' | 'deep_link' | 'reminder' | 'digest' | 'local'
  final String priority;
  final String status; // 'unread' | 'read' | 'archived'
  final String deepLink;
  final String createdAt;

  bool get isUnread => status == 'unread';
  bool get isArchived => status == 'archived';

  PaPersonalInboxItem copyWith({
    String? status,
  }) =>
      PaPersonalInboxItem(
        id: id,
        title: title,
        body: body,
        source: source,
        priority: priority,
        status: status ?? this.status,
        deepLink: deepLink,
        createdAt: createdAt,
      );

  Map<String, dynamic> toJson() => {
        'id': id,
        'title': title,
        'body': body,
        'source': source,
        'priority': priority,
        'status': status,
        if (deepLink.isNotEmpty) 'deepLink': deepLink,
        'createdAt': createdAt,
      };

  factory PaPersonalInboxItem.fromJson(Map<String, dynamic> json) {
    return PaPersonalInboxItem(
      id: json['id']?.toString() ?? '',
      title: json['title']?.toString() ?? '',
      body: json['body']?.toString() ?? json['summary']?.toString() ?? '',
      source: json['source']?.toString() ?? 'local',
      priority: json['priority']?.toString() ?? 'normal',
      status: json['status']?.toString() ?? 'unread',
      deepLink: json['deepLink']?.toString() ?? '',
      createdAt: json['createdAt']?.toString() ?? DateTime.now().toUtc().toIso8601String(),
    );
  }
}

class PaPersonalOfflineOp {
  const PaPersonalOfflineOp({
    required this.opId,
    required this.opType,
    required this.payload,
    required this.createdAt,
  });

  final String opId;
  final String opType;
  final Map<String, dynamic> payload;
  final String createdAt;

  Map<String, dynamic> toJson() => {
        'opId': opId,
        'opType': opType,
        'payload': payload,
        'createdAt': createdAt,
      };

  factory PaPersonalOfflineOp.fromJson(Map<String, dynamic> json) {
    final rawPayload = json['payload'];
    return PaPersonalOfflineOp(
      opId: json['opId']?.toString() ?? '',
      opType: json['opType']?.toString() ?? '',
      payload: rawPayload is Map
          ? rawPayload.map((k, v) => MapEntry(k.toString(), v))
          : <String, dynamic>{},
      createdAt: json['createdAt']?.toString() ?? DateTime.now().toUtc().toIso8601String(),
    );
  }
}
