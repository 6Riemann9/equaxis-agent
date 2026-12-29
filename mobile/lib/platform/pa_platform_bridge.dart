import 'dart:async';
import 'dart:convert';
import 'package:flutter/services.dart';

/// 本地闹钟挂载结果
class PaAlarmResult {
  const PaAlarmResult({
    required this.ok,
    this.exact = false,
    this.error,
  });

  final bool ok;
  final bool exact;
  final String? error;
}

/// 系统语音转文字结果
class PaVoiceInputResult {
  const PaVoiceInputResult({
    required this.ok,
    this.transcript = '',
    this.code = '',
    this.error,
  });

  final bool ok;
  final String transcript;
  final String code;
  final String? error;
}

/// 从 Android Share Sheet 或 equaxis:// 深度链接接收的入站内容
class PaSharedPayload {
  const PaSharedPayload({
    required this.kind,
    required this.mimeType,
    this.subject = '',
    this.text = '',
    this.uri = '',
  });

  /// `share` | `deep_link`
  final String kind;
  final String mimeType;
  final String subject;
  final String text;
  final String uri;

  bool get isDeepLink => kind == 'deep_link';
  bool get isEmpty => subject.trim().isEmpty && text.trim().isEmpty && uri.trim().isEmpty;

  String get displayTitle {
    if (subject.trim().isNotEmpty) return subject.trim();
    if (isDeepLink) return '深度链接跳转';
    if (text.trim().isNotEmpty) {
      final firstLine = text.trim().split('\n').first.trim();
      return firstLine.length > 48 ? '${firstLine.substring(0, 48)}…' : firstLine;
    }
    return '来自系统分享的内容';
  }

  String get displayBody {
    final parts = <String>[];
    if (text.trim().isNotEmpty) parts.add(text.trim());
    if (uri.trim().isNotEmpty && uri.trim() != text.trim()) {
      parts.add('附件/链接: ${uri.trim()}');
    }
    if (parts.isEmpty && mimeType.trim().isNotEmpty) {
      parts.add('类型: ${mimeType.trim()}');
    }
    return parts.join('\n');
  }

  factory PaSharedPayload.fromMap(Map<Object?, Object?> raw) {
    return PaSharedPayload(
      kind: raw['kind']?.toString().trim().isNotEmpty == true
          ? raw['kind']!.toString().trim()
          : 'share',
      mimeType: raw['mimeType']?.toString().trim().isNotEmpty == true
          ? raw['mimeType']!.toString().trim()
          : 'text/plain',
      subject: raw['subject']?.toString().trim() ?? '',
      text: raw['text']?.toString().trim() ?? '',
      uri: raw['uri']?.toString().trim() ?? '',
    );
  }
}

/// Android 平台原生能力桥接抽象（本地闹钟、Share Intent、系统语音输入、硬件加速 AES-256-GCM 加解密）
abstract class PaPlatformBridge {
  Future<PaAlarmResult> scheduleAlarm({
    required String id,
    required String title,
    required String body,
    required int triggerAtMs,
  });

  Future<bool> cancelAlarm(String id);

  Future<PaSharedPayload?> takeInitialShare();

  Stream<PaSharedPayload> get sharedPayloads;

  Future<PaVoiceInputResult> requestVoiceTranscript({String? prompt});

  Future<Map<String, dynamic>?> encryptPersonalEnvelope({
    required Map<String, dynamic> payload,
    required String keyB64,
    required String keyId,
    required int rev,
  });

  Future<Map<String, dynamic>?> decryptPersonalEnvelope({
    required Map<String, dynamic> envelope,
    required String keyB64,
  });

  Future<({bool ok, String launched, String? error})> launchAppHandoff({
    required String deepLink,
    String webUrl = '',
  });

  void dispose();
}

/// 基于 MethodChannel `dev.equaxis.pa/platform` 的真实 Android 原生桥接
class MethodChannelPaPlatformBridge implements PaPlatformBridge {
  MethodChannelPaPlatformBridge({MethodChannel? channel})
      : _channel = channel ?? const MethodChannel('dev.equaxis.pa/platform') {
    _channel.setMethodCallHandler(_handlePlatformCall);
  }

  final MethodChannel _channel;
  final StreamController<PaSharedPayload> _shareCtrl =
      StreamController<PaSharedPayload>.broadcast();
  bool _disposed = false;

  Future<void> _handlePlatformCall(MethodCall call) async {
    if (_disposed) return;
    if (call.method == 'onSharedPayload' && call.arguments is Map) {
      final parsed = PaSharedPayload.fromMap(call.arguments as Map<Object?, Object?>);
      if (!parsed.isEmpty && !_shareCtrl.isClosed) {
        _shareCtrl.add(parsed);
      }
    }
  }

  @override
  Stream<PaSharedPayload> get sharedPayloads => _shareCtrl.stream;

  @override
  Future<PaAlarmResult> scheduleAlarm({
    required String id,
    required String title,
    required String body,
    required int triggerAtMs,
  }) async {
    try {
      final res = await _channel.invokeMapMethod<String, dynamic>('scheduleLocalAlarm', {
        'id': id,
        'title': title,
        'body': body,
        'triggerAtMs': triggerAtMs,
      });
      if (res == null) {
        return const PaAlarmResult(ok: false, error: 'empty_platform_reply');
      }
      return PaAlarmResult(
        ok: res['ok'] == true,
        exact: res['exact'] == true,
        error: res['error']?.toString(),
      );
    } on MissingPluginException {
      return const PaAlarmResult(ok: false, error: 'platform_unsupported');
    } catch (err) {
      return PaAlarmResult(ok: false, error: err.toString());
    }
  }

  @override
  Future<bool> cancelAlarm(String id) async {
    try {
      final res = await _channel.invokeMethod<bool>('cancelLocalAlarm', {'id': id});
      return res == true;
    } on MissingPluginException {
      return false;
    } catch (_) {
      return false;
    }
  }

  @override
  Future<PaSharedPayload?> takeInitialShare() async {
    try {
      final raw = await _channel.invokeMapMethod<Object?, Object?>('takeInitialShare');
      if (raw == null) return null;
      final parsed = PaSharedPayload.fromMap(raw);
      return parsed.isEmpty ? null : parsed;
    } on MissingPluginException {
      return null;
    } catch (_) {
      return null;
    }
  }

  @override
  Future<PaVoiceInputResult> requestVoiceTranscript({String? prompt}) async {
    try {
      final res = await _channel.invokeMapMethod<String, dynamic>('startVoiceInput', {
        if (prompt != null && prompt.trim().isNotEmpty) 'prompt': prompt.trim(),
      });
      if (res == null) {
        return const PaVoiceInputResult(ok: false, code: 'empty', error: '未收到语音识别返回');
      }
      return PaVoiceInputResult(
        ok: res['ok'] == true,
        transcript: res['transcript']?.toString().trim() ?? '',
        code: res['code']?.toString() ?? '',
        error: res['error']?.toString(),
      );
    } on MissingPluginException {
      return const PaVoiceInputResult(
        ok: false,
        code: 'platform_unsupported',
        error: '当前运行环境不支持系统语音识别',
      );
    } catch (err) {
      return PaVoiceInputResult(ok: false, code: 'error', error: err.toString());
    }
  }

  @override
  Future<Map<String, dynamic>?> encryptPersonalEnvelope({
    required Map<String, dynamic> payload,
    required String keyB64,
    required String keyId,
    required int rev,
  }) async {
    try {
      final res = await _channel.invokeMapMethod<String, dynamic>('encryptPersonalEnvelope', {
        'payloadJson': jsonEncode(payload),
        'keyB64': keyB64,
        'keyId': keyId,
        'rev': rev,
      });
      return res;
    } catch (_) {
      return null;
    }
  }

  @override
  Future<Map<String, dynamic>?> decryptPersonalEnvelope({
    required Map<String, dynamic> envelope,
    required String keyB64,
  }) async {
    try {
      final raw = await _channel.invokeMethod<String>('decryptPersonalEnvelope', {
        'envelopeJson': jsonEncode(envelope),
        'keyB64': keyB64,
      });
      if (raw == null || raw.trim().isEmpty) return null;
      final decoded = jsonDecode(raw);
      if (decoded is Map) {
        return decoded.map((k, v) => MapEntry(k.toString(), v));
      }
      return null;
    } catch (_) {
      return null;
    }
  }

  @override
  Future<({bool ok, String launched, String? error})> launchAppHandoff({
    required String deepLink,
    String webUrl = '',
  }) async {
    try {
      final res = await _channel.invokeMapMethod<String, dynamic>('launchAppHandoff', {
        'deepLink': deepLink,
        'webUrl': webUrl,
      });
      if (res == null) {
        return (ok: false, launched: '', error: 'empty_platform_reply');
      }
      return (
        ok: res['ok'] == true,
        launched: res['launched']?.toString() ?? '',
        error: res['error']?.toString(),
      );
    } on MissingPluginException {
      return (ok: false, launched: '', error: 'platform_unsupported');
    } catch (err) {
      return (ok: false, launched: '', error: err.toString());
    }
  }

  @override
  void dispose() {
    _disposed = true;
    _channel.setMethodCallHandler(null);
    unawaited(_shareCtrl.close());
  }
}

/// 零平台通道依赖的空实现，用于单元测试与非 Android 桌面宿主预览
class NoopPaPlatformBridge implements PaPlatformBridge {
  final StreamController<PaSharedPayload> _shareCtrl =
      StreamController<PaSharedPayload>.broadcast();

  @override
  Stream<PaSharedPayload> get sharedPayloads => _shareCtrl.stream;

  @override
  Future<PaAlarmResult> scheduleAlarm({
    required String id,
    required String title,
    required String body,
    required int triggerAtMs,
  }) async =>
      const PaAlarmResult(ok: false, error: 'noop_platform');

  @override
  Future<bool> cancelAlarm(String id) async => false;

  @override
  Future<PaSharedPayload?> takeInitialShare() async => null;

  @override
  Future<PaVoiceInputResult> requestVoiceTranscript({String? prompt}) async =>
      const PaVoiceInputResult(
        ok: false,
        code: 'platform_unsupported',
        error: '当前运行环境不支持系统语音识别',
      );

  @override
  Future<Map<String, dynamic>?> encryptPersonalEnvelope({
    required Map<String, dynamic> payload,
    required String keyB64,
    required String keyId,
    required int rev,
  }) async =>
      null;

  @override
  Future<Map<String, dynamic>?> decryptPersonalEnvelope({
    required Map<String, dynamic> envelope,
    required String keyB64,
  }) async =>
      null;

  @override
  Future<({bool ok, String launched, String? error})> launchAppHandoff({
    required String deepLink,
    String webUrl = '',
  }) async =>
      (ok: false, launched: '', error: 'noop_platform');

  @override
  void dispose() {
    unawaited(_shareCtrl.close());
  }
}
