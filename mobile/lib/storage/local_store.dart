import 'dart:async';
import 'dart:convert';
import 'package:shared_preferences/shared_preferences.dart';
import '../models/pa_protocol.dart';
import '../theme/equaxis_theme.dart';

/// 本地 KV 存储抽象，方便在 Flutter 单元测试中零平台通道注入内存实现
abstract class PaKvBackend {
  String? getString(String key);
  Future<bool> setString(String key, String value);
  Future<bool> remove(String key);
}

class PrefsKvBackend implements PaKvBackend {
  PrefsKvBackend(this._prefs);
  final SharedPreferences _prefs;

  @override
  String? getString(String key) {
    try {
      return _prefs.getString(key);
    } catch (_) {
      // 底层 SharedPreferences 遇到非 String 损坏值时返回 null，避免崩溃
      return null;
    }
  }

  @override
  Future<bool> setString(String key, String value) => _prefs.setString(key, value);

  @override
  Future<bool> remove(String key) => _prefs.remove(key);
}

class MemoryKvBackend implements PaKvBackend {
  final Map<String, String> _data = {};

  @override
  String? getString(String key) => _data[key];

  @override
  Future<bool> setString(String key, String value) async {
    _data[key] = value;
    return true;
  }

  @override
  Future<bool> remove(String key) async {
    _data.remove(key);
    return true;
  }
}

/// 持久化管理凭据、主题、上下文隔离草稿、离线待发队列与最近会话尾部缓存
class PaLocalStore {
  PaLocalStore(this._kv);

  static const int maxOutboxItems = 30;
  static const int outboxTtlMs = 24 * 3600 * 1000;
  static const int maxArchiveEntries = 5;
  static const int maxTailCacheThreads = 10;
  static const int maxTailCacheMessages = 16;

  static const _kRelayUrl = 'eq.pa.relay';
  static const _kToken = 'eq.pa.token';
  static const _kDeviceId = 'eq.pa.devId';
  static const _kTheme = 'eq.pa.theme';
  static const _kNode = 'eq.pa.node';
  static const _kProjByNode = 'eq.pa.projByNode';
  static const _kSessionByNode = 'eq.pa.sessionByNode';
  static const _kDrafts = 'eq.pa.drafts';
  static const _kOutbox = 'eq.pa.outbox';
  static const _kTailCache = 'eq.pa.tailCache';
  static const _kRtcEnabled = 'eq.pa.rtc';
  static const _kUnsentArchive = 'eq.pa.unsentArchive';

  final PaKvBackend _kv;

  static Future<PaLocalStore> createFromPrefs() async {
    final prefs = await SharedPreferences.getInstance();
    return PaLocalStore(PrefsKvBackend(prefs));
  }

  /// 规范化中继地址（兼容 ws/wss 迁移与尾斜杠清理）；非法格式返回空字符串
  static String normalizeRelayUrl(String raw) {
    var trimmed = raw.trim().replaceAll(RegExp(r'/+$'), '');
    if (trimmed.isEmpty) return '';
    if (trimmed.startsWith('wss://')) {
      trimmed = 'https://${trimmed.substring(6)}';
    } else if (trimmed.startsWith('ws://')) {
      trimmed = 'http://${trimmed.substring(5)}';
    }
    final uri = Uri.tryParse(trimmed);
    if (uri == null ||
        (uri.scheme != 'http' && uri.scheme != 'https') ||
        uri.host.isEmpty ||
        trimmed.contains(RegExp(r'\s'))) {
      return '';
    }
    return trimmed;
  }

  String? _safeGetString(String key) {
    try {
      return _kv.getString(key);
    } catch (_) {
      // 存储层读取异常时返回 null，避免影响其他有效凭据恢复
      return null;
    }
  }

  Future<bool> _safeSetString(String key, String value) async {
    try {
      return await _kv.setString(key, value);
    } catch (_) {
      // 存储层写入异常时返回 false，由调用方保留状态并提示
      return false;
    }
  }

  Future<bool> _safeRemove(String key) async {
    try {
      return await _kv.remove(key);
    } catch (_) {
      // 存储层删除异常时返回 false
      return false;
    }
  }

  String get relayUrl {
    final raw = _safeGetString(_kRelayUrl);
    if (raw == null) return '';
    return normalizeRelayUrl(raw);
  }

  Future<bool> saveRelayUrl(String url) {
    final trimmed = url.trim();
    if (trimmed.isEmpty) return _safeRemove(_kRelayUrl);
    final normalized = normalizeRelayUrl(trimmed);
    if (normalized.isEmpty) return Future<bool>.value(false);
    return _safeSetString(_kRelayUrl, normalized);
  }

  String get token => (_safeGetString(_kToken) ?? '').trim();
  Future<bool> saveToken(String token) {
    final clean = token.trim();
    return clean.isEmpty ? _safeRemove(_kToken) : _safeSetString(_kToken, clean);
  }

  String getOrCreateDeviceId() {
    final existing = (_safeGetString(_kDeviceId) ?? '').trim();
    if (existing.isNotEmpty) return existing;
    final generated = 'and_${DateTime.now().millisecondsSinceEpoch.toRadixString(36)}';
    unawaited(_safeSetString(_kDeviceId, generated));
    return generated;
  }

  EquaxisThemeMode get themeMode => EquaxisThemeMode.fromKey(_safeGetString(_kTheme));
  Future<bool> saveThemeMode(EquaxisThemeMode mode) => _safeSetString(_kTheme, mode.key);

  String get lastNodeId => (_safeGetString(_kNode) ?? '').trim();
  Future<bool> saveLastNodeId(String nodeId) {
    final clean = nodeId.trim();
    return clean.isEmpty ? _safeRemove(_kNode) : _safeSetString(_kNode, clean);
  }

  bool get rtcEnabled => _safeGetString(_kRtcEnabled) != 'off';
  Future<bool> saveRtcEnabled(bool enabled) =>
      _safeSetString(_kRtcEnabled, enabled ? 'on' : 'off');

  Map<String, String> loadStringMap(String key) {
    final raw = _safeGetString(key);
    if (raw == null || raw.trim().isEmpty) return {};
    try {
      final decoded = jsonDecode(raw);
      if (decoded is Map) {
        final out = <String, String>{};
        decoded.forEach((k, v) {
          final keyStr = k?.toString() ?? '';
          if (keyStr.trim().isEmpty || v == null || v is Map || v is List) return;
          final valStr = v.toString();
          if (valStr.trim().isEmpty) return;
          out[keyStr] = valStr;
        });
        return out;
      }
    } catch (_) {
      // 损坏的本地 JSON 回退空映射
    }
    return {};
  }

  Map<String, String> get projByNode => loadStringMap(_kProjByNode);
  Future<bool> saveProjByNode(Map<String, String> map) =>
      _safeSetString(_kProjByNode, jsonEncode(map));

  Map<String, String> get sessionByNode => loadStringMap(_kSessionByNode);
  Future<bool> saveSessionByNode(Map<String, String> map) =>
      _safeSetString(_kSessionByNode, jsonEncode(map));

  Map<String, String> get drafts => loadStringMap(_kDrafts);
  Future<bool> saveDrafts(Map<String, String> map) =>
      _safeSetString(_kDrafts, jsonEncode(map));

  List<PaOutboxItem> loadOutbox() {
    final raw = _safeGetString(_kOutbox);
    if (raw == null || raw.trim().isEmpty) return [];
    try {
      final decoded = jsonDecode(raw);
      if (decoded is List) {
        final cutoff = DateTime.now().millisecondsSinceEpoch - outboxTtlMs;
        final seenCmdIds = <String>{};
        final items = <PaOutboxItem>[];
        for (final entry in decoded) {
          if (entry is! Map) continue;
          try {
            final item = PaOutboxItem.fromJson(
              entry.map((k, v) => MapEntry(k.toString(), v)),
            );
            if (item.cmdId.isEmpty || item.createdAt < cutoff) continue;
            if (!seenCmdIds.add(item.cmdId)) continue;
            items.add(item);
          } catch (_) {
            // 单条待发记录反序列化失败时跳过，保留其余有效待发条目
          }
        }
        return items;
      }
    } catch (_) {
      // 损坏的待发队列 JSON 回退空列表
    }
    return [];
  }

  /// 持久化待发队列：严格遵守 maxOutboxItems 上限，绝不静默截断丢弃旧条目
  Future<bool> saveOutbox(List<PaOutboxItem> items) async {
    if (items.length > maxOutboxItems) {
      return false;
    }
    return _safeSetString(
      _kOutbox,
      jsonEncode(items.map((e) => e.toJson()).toList()),
    );
  }

  Map<String, List<PaChatMessage>> loadTailCache() {
    final raw = _safeGetString(_kTailCache);
    if (raw == null || raw.trim().isEmpty) return {};
    try {
      final decoded = jsonDecode(raw);
      if (decoded is Map) {
        final out = <String, List<PaChatMessage>>{};
        decoded.forEach((k, v) {
          final keyStr = k?.toString() ?? '';
          if (keyStr.trim().isEmpty || v is! List) return;
          final msgs = <PaChatMessage>[];
          for (final m in v) {
            if (m is! Map) continue;
            try {
              msgs.add(PaChatMessage.fromJson(m.map((mk, mv) => MapEntry(mk.toString(), mv))));
            } catch (_) {
              // 忽略单条损坏缓存消息
            }
          }
          if (msgs.isNotEmpty) {
            out[keyStr] = msgs;
          }
        });
        return out;
      }
    } catch (_) {
      // 损坏的会话尾部缓存回退空映射
    }
    return {};
  }

  Future<bool> saveTailCache(Map<String, List<PaChatMessage>> cache) {
    final trimmed = <String, List<Map<String, dynamic>>>{};
    final keys = cache.keys.toList();
    final start = keys.length > maxTailCacheThreads ? keys.length - maxTailCacheThreads : 0;
    for (var i = start; i < keys.length; i++) {
      final k = keys[i];
      final list = cache[k] ?? const [];
      final slice = list.length > maxTailCacheMessages
          ? list.sublist(list.length - maxTailCacheMessages)
          : list;
      trimmed[k] = slice.map((m) => m.toJson()).toList();
    }
    return _safeSetString(_kTailCache, jsonEncode(trimmed));
  }

  /// 清空当前登录账号的运行时持久化键值（保留主题、RTC 开关、设备 ID 与隔离的未发内容归档）
  Future<void> clearAccountData() async {
    await Future.wait([
      _safeRemove(_kToken),
      _safeRemove(_kNode),
      _safeRemove(_kProjByNode),
      _safeRemove(_kSessionByNode),
      _safeRemove(_kDrafts),
      _safeRemove(_kOutbox),
      _safeRemove(_kTailCache),
    ]);
  }

  List<PaUnsentArchiveEntry> loadUnsentArchive() {
    final raw = _safeGetString(_kUnsentArchive);
    if (raw == null || raw.trim().isEmpty) return [];
    try {
      final decoded = jsonDecode(raw);
      if (decoded is List) {
        final cutoff = DateTime.now().millisecondsSinceEpoch - outboxTtlMs;
        final entries = <PaUnsentArchiveEntry>[];
        for (final rawEntry in decoded) {
          if (rawEntry is! Map) continue;
          try {
            final entry = PaUnsentArchiveEntry.fromJson(
              rawEntry.map((k, v) => MapEntry(k.toString(), v)),
            );
            if (entry.relayUrl.isNotEmpty &&
                entry.savedAt >= cutoff &&
                (entry.drafts.isNotEmpty || entry.outbox.isNotEmpty)) {
              entries.add(entry);
            }
          } catch (_) {
            // 忽略单条损坏归档记录
          }
        }
        return entries;
      }
    } catch (_) {
      // 损坏的归档 JSON 回退空列表
    }
    return [];
  }

  Future<bool> saveUnsentArchive(List<PaUnsentArchiveEntry> entries) {
    final valid = entries
        .where((e) => e.relayUrl.isNotEmpty && (e.drafts.isNotEmpty || e.outbox.isNotEmpty))
        .toList();
    if (valid.isEmpty) {
      return _safeRemove(_kUnsentArchive);
    }
    final capped =
        valid.length > maxArchiveEntries ? valid.sublist(valid.length - maxArchiveEntries) : valid;
    return _safeSetString(_kUnsentArchive, jsonEncode(capped.map((e) => e.toJson()).toList()));
  }
}

/// 生成不含明文凭据的 16 位十六进制指纹（双 32-bit FNV-1a）
String tokenFingerprint(String token) {
  final clean = token.trim();
  if (clean.isEmpty) return '';
  var h1 = 0x811c9dc5;
  var h2 = 0x9e3779b9;
  for (final unit in clean.codeUnits) {
    h1 = ((h1 ^ unit) * 0x01000193) & 0xffffffff;
    h2 = ((h2 ^ (unit + 17)) * 0x01000193) & 0xffffffff;
  }
  return '${h1.toRadixString(16).padLeft(8, '0')}${h2.toRadixString(16).padLeft(8, '0')}';
}

class PaUnsentArchiveEntry {
  const PaUnsentArchiveEntry({
    required this.relayUrl,
    required this.tokenFingerprint,
    required this.nodeIds,
    required this.drafts,
    required this.outbox,
    required this.savedAt,
  });

  final String relayUrl;
  final String tokenFingerprint;
  final List<String> nodeIds;
  final Map<String, String> drafts;
  final List<PaOutboxItem> outbox;
  final int savedAt;

  Map<String, dynamic> toJson() => {
        'relayUrl': relayUrl,
        'tokenFingerprint': tokenFingerprint,
        'nodeIds': nodeIds,
        'drafts': drafts,
        'outbox': outbox.map((e) => e.toJson()).toList(),
        'savedAt': savedAt,
      };

  factory PaUnsentArchiveEntry.fromJson(Map<String, dynamic> json) {
    final draftsRaw = json['drafts'];
    final drafts = <String, String>{};
    if (draftsRaw is Map) {
      draftsRaw.forEach((k, v) {
        final keyStr = k?.toString() ?? '';
        if (keyStr.trim().isNotEmpty && v != null && v is! Map && v is! List) {
          final valStr = v.toString();
          if (valStr.trim().isNotEmpty) {
            drafts[keyStr] = valStr;
          }
        }
      });
    }
    final outboxRaw = json['outbox'];
    final outbox = <PaOutboxItem>[];
    if (outboxRaw is List) {
      final seenIds = <String>{};
      for (final e in outboxRaw) {
        if (e is! Map) continue;
        try {
          final item = PaOutboxItem.fromJson(e.map((k, v) => MapEntry(k.toString(), v)));
          if (item.cmdId.isNotEmpty && seenIds.add(item.cmdId)) {
            outbox.add(item);
          }
        } catch (_) {
          // 忽略单条损坏归档队列条目
        }
      }
    }
    final nodesRaw = json['nodeIds'];
    final nodeIds = nodesRaw is List
        ? nodesRaw.map((e) => e?.toString() ?? '').where((s) => s.isNotEmpty).toList()
        : <String>[];
    final rawRelay = json['relayUrl']?.toString() ?? '';
    final normalizedRelay = PaLocalStore.normalizeRelayUrl(rawRelay);
    return PaUnsentArchiveEntry(
      relayUrl: normalizedRelay.isNotEmpty ? normalizedRelay : rawRelay.trim(),
      tokenFingerprint: json['tokenFingerprint']?.toString() ?? '',
      nodeIds: nodeIds,
      drafts: drafts,
      outbox: outbox,
      savedAt: int.tryParse(json['savedAt']?.toString() ?? '0') ?? 0,
    );
  }
}
