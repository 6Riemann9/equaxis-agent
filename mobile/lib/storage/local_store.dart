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
  String? getString(String key) => _prefs.getString(key);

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

  final PaKvBackend _kv;

  static Future<PaLocalStore> createFromPrefs() async {
    final prefs = await SharedPreferences.getInstance();
    return PaLocalStore(PrefsKvBackend(prefs));
  }

  String get relayUrl => _kv.getString(_kRelayUrl) ?? '';
  Future<void> saveRelayUrl(String url) =>
      url.trim().isEmpty ? _kv.remove(_kRelayUrl) : _kv.setString(_kRelayUrl, url.trim());

  String get token => _kv.getString(_kToken) ?? '';
  Future<void> saveToken(String token) =>
      token.trim().isEmpty ? _kv.remove(_kToken) : _kv.setString(_kToken, token.trim());

  String getOrCreateDeviceId() {
    final existing = _kv.getString(_kDeviceId);
    if (existing != null && existing.isNotEmpty) return existing;
    final generated = 'and_${DateTime.now().millisecondsSinceEpoch.toRadixString(36)}';
    _kv.setString(_kDeviceId, generated);
    return generated;
  }

  EquaxisThemeMode get themeMode => EquaxisThemeMode.fromKey(_kv.getString(_kTheme));
  Future<void> saveThemeMode(EquaxisThemeMode mode) => _kv.setString(_kTheme, mode.key);

  String get lastNodeId => _kv.getString(_kNode) ?? '';
  Future<void> saveLastNodeId(String nodeId) =>
      nodeId.trim().isEmpty ? _kv.remove(_kNode) : _kv.setString(_kNode, nodeId.trim());

  bool get rtcEnabled => _kv.getString(_kRtcEnabled) != 'off';
  Future<void> saveRtcEnabled(bool enabled) =>
      _kv.setString(_kRtcEnabled, enabled ? 'on' : 'off');

  Map<String, String> loadStringMap(String key) {
    final raw = _kv.getString(key);
    if (raw == null || raw.isEmpty) return {};
    try {
      final decoded = jsonDecode(raw);
      if (decoded is Map) {
        return decoded.map((k, v) => MapEntry(k.toString(), v?.toString() ?? ''));
      }
    } catch (_) {
      // 损坏的本地 JSON 回退空映射
    }
    return {};
  }

  Map<String, String> get projByNode => loadStringMap(_kProjByNode);
  Future<void> saveProjByNode(Map<String, String> map) =>
      _kv.setString(_kProjByNode, jsonEncode(map));

  Map<String, String> get sessionByNode => loadStringMap(_kSessionByNode);
  Future<void> saveSessionByNode(Map<String, String> map) =>
      _kv.setString(_kSessionByNode, jsonEncode(map));

  Map<String, String> get drafts => loadStringMap(_kDrafts);
  Future<void> saveDrafts(Map<String, String> map) => _kv.setString(_kDrafts, jsonEncode(map));

  List<PaOutboxItem> loadOutbox() {
    final raw = _kv.getString(_kOutbox);
    if (raw == null || raw.isEmpty) return [];
    try {
      final decoded = jsonDecode(raw);
      if (decoded is List) {
        final cutoff = DateTime.now().millisecondsSinceEpoch - 24 * 3600 * 1000;
        return decoded
            .whereType<Map>()
            .map((e) => PaOutboxItem.fromJson(e.map((k, v) => MapEntry(k.toString(), v))))
            .where((item) => item.cmdId.isNotEmpty && item.createdAt >= cutoff)
            .toList();
      }
    } catch (_) {
      // 损坏的待发队列 JSON 回退空列表
    }
    return [];
  }

  Future<bool> saveOutbox(List<PaOutboxItem> items) {
    final capped = items.length > 30 ? items.sublist(items.length - 30) : items;
    return _kv.setString(_kOutbox, jsonEncode(capped.map((e) => e.toJson()).toList()));
  }

  Map<String, List<PaChatMessage>> loadTailCache() {
    final raw = _kv.getString(_kTailCache);
    if (raw == null || raw.isEmpty) return {};
    try {
      final decoded = jsonDecode(raw);
      if (decoded is Map) {
        final out = <String, List<PaChatMessage>>{};
        decoded.forEach((k, v) {
          if (v is List) {
            out[k.toString()] = v
                .whereType<Map>()
                .map((m) => PaChatMessage.fromJson(m.map((mk, mv) => MapEntry(mk.toString(), mv))))
                .toList();
          }
        });
        return out;
      }
    } catch (_) {
      // 损坏的会话尾部缓存回退空映射
    }
    return {};
  }

  Future<void> saveTailCache(Map<String, List<PaChatMessage>> cache) {
    final trimmed = <String, List<Map<String, dynamic>>>{};
    final keys = cache.keys.toList();
    final start = keys.length > 10 ? keys.length - 10 : 0;
    for (var i = start; i < keys.length; i++) {
      final k = keys[i];
      final list = cache[k] ?? const [];
      final slice = list.length > 16 ? list.sublist(list.length - 16) : list;
      trimmed[k] = slice.map((m) => m.toJson()).toList();
    }
    return _kv.setString(_kTailCache, jsonEncode(trimmed));
  }
}
