import 'dart:async';
import 'dart:convert';
import 'package:flutter/foundation.dart';
import '../models/pa_personal_models.dart';
import '../platform/pa_platform_bridge.dart';
import '../storage/local_store.dart';
import '../transport/pa_transport.dart';
import 'pa_controller.dart';

/// 移动端个人空间本地状态与端到端加密同步存储（不保存个人记忆原文与 OAuth 凭据，仅缓存授权摘要与低风险离线操作）
class PaPersonalStore extends ChangeNotifier {
  PaPersonalStore({
    required this.kv,
    required this.platform,
    this.controller,
  }) {
    _restoreFromKv();
    _shareSub = platform.sharedPayloads.listen((payload) {
      unawaited(captureSharedPayload(payload));
    });
    final ctrl = controller;
    if (ctrl != null) {
      _syncFrameSub = ctrl.personalSyncFrames.listen(_handleSyncFrame);
      ctrl.addListener(_onControllerChanged);
      if (ctrl.isAuthenticated &&
          ctrl.connectionPhase == PaConnectionPhase.open) {
        _subscribeIfReady();
      }
    }
    unawaited(_consumeInitialShare());
  }

  static const _kCacheKey = 'eq.pa.personal.cache.v1';
  static const _kOutboxKey = 'eq.pa.personal.outbox.v1';
  static const _kSyncKeyB64 = 'eq.pa.personal.syncKeyB64.v1';
  static const _kSyncKeyId = 'eq.pa.personal.syncKeyId.v1';
  static const int maxOfflineOps = 200;

  final PaKvBackend kv;
  final PaPlatformBridge platform;
  final PaController? controller;

  StreamSubscription<PaSharedPayload>? _shareSub;
  StreamSubscription<Map<String, dynamic>>? _syncFrameSub;

  final List<PaPersonalTodo> _todos = [];
  final List<PaPersonalReminder> _reminders = [];
  final List<PaPersonalInboxItem> _inbox = [];
  final List<PaPersonalOfflineOp> _offlineOps = [];

  String _syncKeyB64 = '';
  String _syncKeyId = '';
  int _rev = 0;
  bool _primaryOnline = false;
  String _lastSyncError = '';
  String _lastSnapshotAt = '';
  PaSharedPayload? _latestCapturedShare;
  int _idSeq = 0;
  bool _subscribed = false;
  bool _disposed = false;

  List<PaPersonalTodo> get todos => List.unmodifiable(_todos);
  List<PaPersonalReminder> get reminders => List.unmodifiable(_reminders);
  List<PaPersonalInboxItem> get inbox =>
      List.unmodifiable(_inbox.where((e) => !e.isArchived));
  List<PaPersonalOfflineOp> get offlineOps => List.unmodifiable(_offlineOps);

  bool get hasSyncKey => _syncKeyB64.isNotEmpty && _syncKeyId.isNotEmpty;
  String get syncKeyId => _syncKeyId;
  int get rev => _rev;
  bool get primaryOnline => _primaryOnline;
  String get lastSyncError => _lastSyncError;
  String get lastSnapshotAt => _lastSnapshotAt;
  PaSharedPayload? get latestCapturedShare => _latestCapturedShare;

  int get openTodoCount => _todos.where((t) => !t.isDone).length;
  int get scheduledReminderCount => _reminders.where((r) => r.isScheduled).length;
  int get unreadInboxCount => _inbox.where((i) => i.isUnread).length;

  /// 主节点是否可视为在线可执行（结合加密同步主节点在线态或 WSS 在线节点态）
  bool get isPrimaryReachable {
    if (_primaryOnline) return true;
    final c = controller;
    if (c == null) return false;
    return c.connectionPhase == PaConnectionPhase.open &&
        c.fleet.nodes.any((n) => n.online);
  }

  String _nextId(String prefix) {
    _idSeq += 1;
    final ts = DateTime.now().millisecondsSinceEpoch.toRadixString(36);
    return '${prefix}_${ts}_$_idSeq';
  }

  String _nowIso() => DateTime.now().toUtc().toIso8601String();

  Future<void> _consumeInitialShare() async {
    final initial = await platform.takeInitialShare();
    if (initial != null && !_disposed) {
      await captureSharedPayload(initial);
    }
  }

  void _onControllerChanged() {
    final c = controller;
    if (_disposed || c == null) return;
    if (c.isAuthenticated && c.connectionPhase == PaConnectionPhase.open) {
      if (!_subscribed) {
        _subscribeIfReady();
      }
    } else {
      _subscribed = false;
      if (_primaryOnline) {
        _primaryOnline = false;
        _safeNotify();
      }
    }
  }

  void _subscribeIfReady() {
    final c = controller;
    if (_disposed || c == null || !hasSyncKey) return;
    if (c.connectionPhase != PaConnectionPhase.open) return;
    final sent = c.sendPersonalSyncFrame({
      'type': 'personal_snapshot_fetch',
    });
    if (sent) {
      _subscribed = true;
      unawaited(flushOfflineOps());
    }
  }

  Future<bool> configureSyncKey({
    required String keyB64,
    required String keyId,
  }) async {
    final cleanKey = keyB64.trim();
    final cleanId = keyId.trim();
    if (cleanKey.isEmpty || cleanId.isEmpty) {
      _lastSyncError = '请同时填写 E2E 同步密钥（Base64）与 Key ID';
      _safeNotify();
      return false;
    }
    try {
      final raw = base64Decode(cleanKey);
      if (raw.length != 32) {
        _lastSyncError = '同步密钥必须为 32 字节（AES-256-GCM Base64）';
        _safeNotify();
        return false;
      }
    } catch (_) {
      _lastSyncError = '同步密钥不是合法的 Base64 格式';
      _safeNotify();
      return false;
    }
    _syncKeyB64 = cleanKey;
    _syncKeyId = cleanId;
    _lastSyncError = '';
    await kv.setString(_kSyncKeyB64, cleanKey);
    await kv.setString(_kSyncKeyId, cleanId);
    _subscribed = false;
    _subscribeIfReady();
    _safeNotify();
    return true;
  }

  Future<void> clearSyncKey() async {
    _syncKeyB64 = '';
    _syncKeyId = '';
    _subscribed = false;
    _primaryOnline = false;
    _lastSyncError = '';
    await kv.remove(_kSyncKeyB64);
    await kv.remove(_kSyncKeyId);
    _safeNotify();
  }

  /// 显式入队低风险离线操作；对高危审批及外发动作实施默认拒绝并直接报错
  Future<({bool ok, String? error, PaPersonalOfflineOp? op})> enqueueOfflineOp({
    required String opType,
    required Map<String, dynamic> payload,
  }) async {
    final cleanType = opType.trim();
    if (!isAllowedPersonalOfflineOpType(cleanType)) {
      return (
        ok: false,
        error: '高危或未授权操作「$cleanType」禁止离线排队，请等待主节点在线后实时确认',
        op: null,
      );
    }
    if (_offlineOps.length >= maxOfflineOps) {
      return (
        ok: false,
        error: '离线低风险队列已达上限（$maxOfflineOps 条），请连线同步后再试',
        op: null,
      );
    }
    final op = PaPersonalOfflineOp(
      opId: _nextId('op'),
      opType: cleanType,
      payload: Map<String, dynamic>.from(payload),
      createdAt: _nowIso(),
    );
    _offlineOps.add(op);
    await _persistOutbox();
    _safeNotify();
    unawaited(flushOfflineOps());
    return (ok: true, error: null, op: op);
  }

  Future<PaPersonalTodo?> addTodo(String title, {String? dueAt}) async {
    final clean = title.trim();
    if (clean.isEmpty) return null;
    final todo = PaPersonalTodo(
      id: _nextId('todo'),
      title: clean,
      status: 'open',
      dueAt: dueAt,
      updatedAt: _nowIso(),
    );
    _todos.insert(0, todo);
    await _persistCache();
    await enqueueOfflineOp(
      opType: 'todo_create',
      payload: {
        'id': todo.id,
        'title': todo.title,
        if (dueAt != null && dueAt.isNotEmpty) 'dueAt': dueAt,
      },
    );
    return todo;
  }

  Future<void> toggleTodo(String id) async {
    final idx = _todos.indexWhere((t) => t.id == id);
    if (idx < 0) return;
    final prev = _todos[idx];
    final nextDone = !prev.isDone;
    _todos[idx] = prev.copyWith(
      status: nextDone ? 'done' : 'open',
      updatedAt: _nowIso(),
    );
    await _persistCache();
    await enqueueOfflineOp(
      opType: nextDone ? 'todo_complete' : 'todo_reopen',
      payload: {'id': id},
    );
  }

  /// 创建个人提醒并立即挂载 Android 本地闹钟（电脑休眠时手机仍按时提醒）
  Future<PaPersonalReminder?> addReminder({
    required String title,
    required DateTime fireAt,
    String notes = '',
  }) async {
    final clean = title.trim();
    if (clean.isEmpty) return null;
    final id = _nextId('rem');
    final utcFire = fireAt.toUtc();
    final alarmRes = await platform.scheduleAlarm(
      id: id,
      title: clean,
      body: notes.trim().isNotEmpty ? notes.trim() : 'Equaxis 本地定时提醒',
      triggerAtMs: utcFire.millisecondsSinceEpoch,
    );
    final rem = PaPersonalReminder(
      id: id,
      title: clean,
      fireAt: utcFire.toIso8601String(),
      status: 'scheduled',
      notes: notes.trim(),
      alarmScheduled: alarmRes.ok,
      alarmExact: alarmRes.exact,
    );
    _reminders.insert(0, rem);
    await _persistCache();
    await enqueueOfflineOp(
      opType: 'reminder_create',
      payload: {
        'id': rem.id,
        'title': rem.title,
        'fireAt': rem.fireAt,
        if (rem.notes.isNotEmpty) 'notes': rem.notes,
      },
    );
    return rem;
  }

  Future<void> snoozeReminder(
    String id, {
    Duration delta = const Duration(minutes: 15),
  }) async {
    final idx = _reminders.indexWhere((r) => r.id == id);
    if (idx < 0) return;
    final prev = _reminders[idx];
    final base = prev.fireDateTime != null && prev.fireDateTime!.isAfter(DateTime.now())
        ? prev.fireDateTime!
        : DateTime.now();
    final nextTime = base.add(delta).toUtc();
    final alarmRes = await platform.scheduleAlarm(
      id: id,
      title: prev.title,
      body: prev.notes.isNotEmpty ? prev.notes : 'Equaxis 本地定时提醒（已推迟）',
      triggerAtMs: nextTime.millisecondsSinceEpoch,
    );
    _reminders[idx] = prev.copyWith(
      fireAt: nextTime.toIso8601String(),
      status: 'scheduled',
      alarmScheduled: alarmRes.ok,
      alarmExact: alarmRes.exact,
    );
    await _persistCache();
    await enqueueOfflineOp(
      opType: 'reminder_snooze',
      payload: {'id': id, 'fireAt': nextTime.toIso8601String()},
    );
  }

  Future<void> ackReminder(String id) async {
    final idx = _reminders.indexWhere((r) => r.id == id);
    if (idx < 0) return;
    await platform.cancelAlarm(id);
    _reminders[idx] = _reminders[idx].copyWith(
      status: 'acked',
      alarmScheduled: false,
      alarmExact: false,
    );
    await _persistCache();
    await enqueueOfflineOp(opType: 'reminder_ack', payload: {'id': id});
  }

  Future<void> cancelReminder(String id) async {
    final idx = _reminders.indexWhere((r) => r.id == id);
    if (idx < 0) return;
    await platform.cancelAlarm(id);
    _reminders[idx] = _reminders[idx].copyWith(
      status: 'cancelled',
      alarmScheduled: false,
      alarmExact: false,
    );
    await _persistCache();
    await enqueueOfflineOp(opType: 'reminder_cancel', payload: {'id': id});
  }

  /// 将系统分享（Share Intent）或 equaxis:// 深链收录到 PA 收件箱，并排队同步到主节点
  Future<PaPersonalInboxItem?> captureSharedPayload(PaSharedPayload shared) async {
    if (shared.isEmpty) return null;
    _latestCapturedShare = shared;
    final item = PaPersonalInboxItem(
      id: _nextId('inb'),
      title: shared.displayTitle,
      body: shared.displayBody,
      source: shared.isDeepLink ? 'deep_link' : 'share_intent',
      priority: shared.isDeepLink ? 'high' : 'normal',
      status: 'unread',
      deepLink: shared.isDeepLink ? shared.uri : '',
      createdAt: _nowIso(),
    );
    _inbox.insert(0, item);
    await _persistCache();
    await enqueueOfflineOp(
      opType: 'inbox_capture',
      payload: {
        'id': item.id,
        'title': item.title,
        'body': item.body,
        'source': item.source,
        if (item.deepLink.isNotEmpty) 'deepLink': item.deepLink,
      },
    );
    return item;
  }

  Future<PaPersonalInboxItem?> addLocalNote(String title, {String body = ''}) async {
    final clean = title.trim();
    if (clean.isEmpty) return null;
    final item = PaPersonalInboxItem(
      id: _nextId('inb'),
      title: clean,
      body: body.trim(),
      source: 'local',
      status: 'unread',
      createdAt: _nowIso(),
    );
    _inbox.insert(0, item);
    await _persistCache();
    await enqueueOfflineOp(
      opType: 'inbox_capture',
      payload: {
        'id': item.id,
        'title': item.title,
        'body': item.body,
        'source': 'mobile_capture',
      },
    );
    return item;
  }

  Future<void> markInboxRead(String id) async {
    final idx = _inbox.indexWhere((e) => e.id == id);
    if (idx < 0) return;
    _inbox[idx] = _inbox[idx].copyWith(status: 'read');
    await _persistCache();
    await enqueueOfflineOp(opType: 'inbox_mark_read', payload: {'id': id});
  }

  Future<void> archiveInboxItem(String id) async {
    final idx = _inbox.indexWhere((e) => e.id == id);
    if (idx < 0) return;
    _inbox[idx] = _inbox[idx].copyWith(status: 'archived');
    await _persistCache();
    await enqueueOfflineOp(opType: 'inbox_archive', payload: {'id': id});
  }

  void dismissLatestCapturedShare() {
    if (_latestCapturedShare == null) return;
    _latestCapturedShare = null;
    _safeNotify();
  }

  /// 将已入队的低风险离线操作加密为 AES-256-GCM 信封后经独立通道上行同步
  Future<void> flushOfflineOps() async {
    final c = controller;
    if (_disposed || c == null || !hasSyncKey || _offlineOps.isEmpty) return;
    if (c.connectionPhase != PaConnectionPhase.open) return;

    final pending = List<PaPersonalOfflineOp>.from(_offlineOps);
    for (final op in pending) {
      if (!isAllowedPersonalOfflineOpType(op.opType)) continue;
      final envelope = await platform.encryptPersonalEnvelope(
        payload: op.payload,
        keyB64: _syncKeyB64,
        keyId: _syncKeyId,
        rev: _rev,
      );
      if (envelope == null) return;
      final ok = c.sendPersonalSyncFrame({
        'type': 'personal_offline_enqueue',
        'op': {
          'opId': op.opId,
          'opType': op.opType,
          'createdAt': op.createdAt,
          'envelope': envelope,
        },
      });
      if (!ok) return;
    }
  }

  void _handleSyncFrame(Map<String, dynamic> frame) {
    if (_disposed) return;
    final type = frame['type']?.toString() ?? '';
    if (type == 'personal_snapshot_data' ||
        type == 'personal_snapshot_update' ||
        type == 'personal_sync_snapshot') {
      unawaited(_applyEncryptedSnapshotFrame(frame));
      return;
    }
    if (type == 'personal_offline_settled') {
      final rawIds = frame['opIds'];
      if (rawIds is List) {
        final idSet = rawIds.map((e) => e.toString()).where((s) => s.isNotEmpty).toSet();
        final before = _offlineOps.length;
        _offlineOps.removeWhere((e) => idSet.contains(e.opId));
        if (_offlineOps.length != before) {
          unawaited(_persistOutbox());
          _safeNotify();
        }
      }
      return;
    }
    if (type == 'personal_offline_ack_client' || type == 'personal_sync_op_ack') {
      final ok = frame['ok'] != false;
      final opId = frame['opId']?.toString() ?? '';
      if (!ok) {
        _lastSyncError = frame['error']?.toString() ?? '个人离线操作被拒绝';
        _safeNotify();
        return;
      }
      if (opId.isNotEmpty && type == 'personal_sync_op_ack') {
        final before = _offlineOps.length;
        _offlineOps.removeWhere((e) => e.opId == opId);
        if (_offlineOps.length != before) {
          unawaited(_persistOutbox());
          _safeNotify();
        }
      }
      return;
    }
    if (type == 'personal_sync_error') {
      _lastSyncError = frame['error']?.toString() ?? '个人同步通道异常';
      _safeNotify();
    }
  }

  Future<void> _applyEncryptedSnapshotFrame(Map<String, dynamic> frame) async {
    if (frame['primaryOnline'] is bool) {
      _primaryOnline = frame['primaryOnline'] == true;
    } else if ((frame['primaryNodeId']?.toString() ?? '').isNotEmpty) {
      _primaryOnline = true;
    }
    final envRaw = frame['envelope'];
    if (envRaw is! Map) {
      _safeNotify();
      return;
    }
    if (!hasSyncKey) {
      _lastSyncError = '收到主节点加密个人快照，请在收件箱配置 E2E 同步密钥解锁';
      _safeNotify();
      return;
    }
    final envelope = envRaw.map((k, v) => MapEntry(k.toString(), v));
    final decrypted = await platform.decryptPersonalEnvelope(
      envelope: envelope,
      keyB64: _syncKeyB64,
    );
    if (_disposed) return;
    if (decrypted == null) {
      _lastSyncError = '个人加密快照解密失败，请核对本机 E2E 同步密钥';
      _safeNotify();
      return;
    }

    _lastSyncError = '';
    final nextRev = int.tryParse(envelope['rev']?.toString() ?? '') ?? _rev;
    if (nextRev >= _rev) _rev = nextRev;
    _lastSnapshotAt = envelope['updatedAt']?.toString() ?? _nowIso();

    final prevReminderIds = _reminders.map((r) => r.id).toSet();

    final rawTodos = decrypted['todos'];
    if (rawTodos is List) {
      _todos
        ..clear()
        ..addAll(
          rawTodos
              .whereType<Map>()
              .map((e) => PaPersonalTodo.fromJson(e.map((k, v) => MapEntry(k.toString(), v))))
              .where((t) => t.id.isNotEmpty),
        );
    }

    final rawReminders = decrypted['reminders'];
    if (rawReminders is List) {
      final parsed = rawReminders
          .whereType<Map>()
          .map((e) => PaPersonalReminder.fromJson(e.map((k, v) => MapEntry(k.toString(), v))))
          .where((r) => r.id.isNotEmpty)
          .toList();
      final synced = <PaPersonalReminder>[];
      final nextActiveIds = <String>{};
      final nowMs = DateTime.now().millisecondsSinceEpoch;
      for (final rem in parsed) {
        final fireDt = rem.fireDateTime;
        if (rem.isScheduled && fireDt != null && fireDt.millisecondsSinceEpoch > nowMs) {
          nextActiveIds.add(rem.id);
          final res = await platform.scheduleAlarm(
            id: rem.id,
            title: rem.title,
            body: rem.notes.isNotEmpty ? rem.notes : 'Equaxis 同步提醒',
            triggerAtMs: fireDt.millisecondsSinceEpoch,
          );
          synced.add(rem.copyWith(alarmScheduled: res.ok, alarmExact: res.exact));
        } else {
          synced.add(rem.copyWith(alarmScheduled: false, alarmExact: false));
        }
      }
      for (final oldId in prevReminderIds) {
        if (!nextActiveIds.contains(oldId)) {
          await platform.cancelAlarm(oldId);
        }
      }
      _reminders
        ..clear()
        ..addAll(synced);
    }

    final rawInbox = decrypted['inbox'];
    if (rawInbox is List) {
      _inbox
        ..clear()
        ..addAll(
          rawInbox
              .whereType<Map>()
              .map((e) => PaPersonalInboxItem.fromJson(e.map((k, v) => MapEntry(k.toString(), v))))
              .where((i) => i.id.isNotEmpty),
        );
    }

    await _persistCache();
    _safeNotify();
    unawaited(flushOfflineOps());
  }

  void _restoreFromKv() {
    _syncKeyB64 = (kv.getString(_kSyncKeyB64) ?? '').trim();
    _syncKeyId = (kv.getString(_kSyncKeyId) ?? '').trim();

    final rawCache = kv.getString(_kCacheKey);
    if (rawCache != null && rawCache.trim().isNotEmpty) {
      try {
        final decoded = jsonDecode(rawCache);
        if (decoded is Map) {
          _rev = int.tryParse(decoded['rev']?.toString() ?? '0') ?? 0;
          _lastSnapshotAt = decoded['lastSnapshotAt']?.toString() ?? '';
          if (decoded['todos'] is List) {
            for (final entry in decoded['todos'] as List) {
              if (entry is Map) {
                final item = PaPersonalTodo.fromJson(
                  entry.map((k, v) => MapEntry(k.toString(), v)),
                );
                if (item.id.isNotEmpty) _todos.add(item);
              }
            }
          }
          if (decoded['reminders'] is List) {
            for (final entry in decoded['reminders'] as List) {
              if (entry is Map) {
                final item = PaPersonalReminder.fromJson(
                  entry.map((k, v) => MapEntry(k.toString(), v)),
                );
                if (item.id.isNotEmpty) _reminders.add(item);
              }
            }
          }
          if (decoded['inbox'] is List) {
            for (final entry in decoded['inbox'] as List) {
              if (entry is Map) {
                final item = PaPersonalInboxItem.fromJson(
                  entry.map((k, v) => MapEntry(k.toString(), v)),
                );
                if (item.id.isNotEmpty) _inbox.add(item);
              }
            }
          }
        }
      } catch (_) {
        // 损坏的个人本地缓存安全回退为空状态
      }
    }

    final rawOutbox = kv.getString(_kOutboxKey);
    if (rawOutbox != null && rawOutbox.trim().isNotEmpty) {
      try {
        final decoded = jsonDecode(rawOutbox);
        if (decoded is List) {
          final seen = <String>{};
          for (final entry in decoded) {
            if (entry is Map) {
              final op = PaPersonalOfflineOp.fromJson(
                entry.map((k, v) => MapEntry(k.toString(), v)),
              );
              if (op.opId.isNotEmpty &&
                  isAllowedPersonalOfflineOpType(op.opType) &&
                  seen.add(op.opId)) {
                _offlineOps.add(op);
              }
            }
          }
        }
      } catch (_) {
        // 损坏的个人离线队列安全回退为空
      }
    }
  }

  Future<void> _persistCache() async {
    final payload = {
      'rev': _rev,
      'lastSnapshotAt': _lastSnapshotAt,
      'todos': _todos.map((e) => e.toJson()).toList(),
      'reminders': _reminders.map((e) => e.toJson()).toList(),
      'inbox': _inbox.map((e) => e.toJson()).toList(),
    };
    try {
      await kv.setString(_kCacheKey, jsonEncode(payload));
    } catch (_) {
      // 存储异常时保留内存状态，避免打断交互
    }
  }

  Future<void> _persistOutbox() async {
    try {
      await kv.setString(
        _kOutboxKey,
        jsonEncode(_offlineOps.map((e) => e.toJson()).toList()),
      );
    } catch (_) {
      // 存储异常时保留内存队列
    }
  }

  void _safeNotify() {
    if (!_disposed) notifyListeners();
  }

  @override
  void dispose() {
    _disposed = true;
    unawaited(_shareSub?.cancel());
    unawaited(_syncFrameSub?.cancel());
    controller?.removeListener(_onControllerChanged);
    super.dispose();
  }
}
