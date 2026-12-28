import 'dart:async';
import 'dart:convert';
import 'dart:math';
import 'package:http/http.dart' as http;
import 'package:web_socket_channel/web_socket_channel.dart';
import '../models/pa_protocol.dart';

typedef PaWebSocketConnector = WebSocketChannel Function(Uri uri);

enum PaConnectionPhase { idle, connecting, open, closed }

class PaTransportStatus {
  const PaTransportStatus({
    required this.phase,
    this.revoked = false,
    this.closeCode,
    this.error,
    this.reconnectAttempts = 0,
    this.nextRetryDelayMs,
  });

  final PaConnectionPhase phase;
  final bool revoked;
  final int? closeCode;
  final String? error;
  final int reconnectAttempts;
  final int? nextRetryDelayMs;
}

/// PA 传输层接口，方便单元测试注入内存 Fake 传输实现
abstract class PaTransportClient {
  Stream<Map<String, dynamic>> get frames;
  Stream<PaTransportStatus> get statusStream;
  PaTransportStatus get currentStatus;

  Future<void> connect({required String relayUrl, required String token});
  Future<void> reconnectNow();
  Future<void> disconnect();
  bool sendFrame(Map<String, dynamic> frame);
  void setForeground(bool visible);

  Future<({String pairId, String verifyCode, String expiresAt})> claimPair({
    required String relayUrl,
    required String deviceId,
    required String deviceName,
    String? pairId,
    String? pairCode,
  });

  Future<({String status, String? deviceToken, String? deviceId})> readPairStatus({
    required String relayUrl,
    required String pairId,
    required String deviceId,
  });

  Future<PaPairingTicket> createPairTicket({
    required String relayUrl,
    required String token,
    required String deviceId,
  });

  Future<void> approvePair({
    required String relayUrl,
    required String token,
    required String pairId,
  });

  Future<void> rejectPair({
    required String relayUrl,
    required String token,
    required String pairId,
  });

  Future<({List<PaAuthorizedDevice> devices, List<PaPendingPairRequest> pendingPairs})> listDevices({
    required String relayUrl,
    required String token,
  });

  Future<void> revokeDevice({
    required String relayUrl,
    required String token,
    required String deviceId,
  });

  void dispose();
}

/// 对传输层异常文本做凭据脱敏，防止 `?token=`、`claimSecret`、`Bearer` 或 `eqdv_`/`eqpa_`/`eqnd_` 明文泄露到状态与日志
String sanitizeTransportError(
  Object err, {
  Iterable<String> secrets = const [],
}) {
  var text = err.toString();
  for (final raw in secrets) {
    final secret = raw.trim();
    if (secret.isNotEmpty) {
      text = text.replaceAll(secret, '[REDACTED]');
      final encoded = Uri.encodeQueryComponent(secret);
      if (encoded != secret) {
        text = text.replaceAll(encoded, '[REDACTED]');
      }
    }
  }
  text = text.replaceAllMapped(
    RegExp(
      r'((?:approvalSecret|deviceToken|claimSecret|token|secret|key)=)([^&\s\x27"\)]+)',
      caseSensitive: false,
    ),
    (m) => '${m.group(1)}[REDACTED]',
  );
  text = text.replaceAllMapped(
    RegExp(r'(Bearer\s+)([^\s\x27"\),}]+)', caseSensitive: false),
    (m) => '${m.group(1)}[REDACTED]',
  );
  text = text.replaceAllMapped(
    RegExp(
      r'((?:X-Equaxis-Claim-Secret|Authorization)\s*:\s*)([^\s\x27"\),}]+)',
      caseSensitive: false,
    ),
    (m) => '${m.group(1)}[REDACTED]',
  );
  text = text.replaceAll(RegExp(r'eq(?:dv|pa|nd)_[A-Za-z0-9_-]+'), '[REDACTED]');
  return text;
}

/// 默认基于 HTTP + 加密 WebSocket (WSS) 的 PA Relay 客户端（含 15s 前台保活、握手/HTTP 超时与抖动退避重连）
class DefaultPaTransportClient implements PaTransportClient {
  DefaultPaTransportClient({
    http.Client? httpClient,
    PaWebSocketConnector? wsConnector,
    this.wsConnectTimeout = const Duration(seconds: 10),
    this.httpTimeout = const Duration(seconds: 15),
    this.foregroundPingTimeout = const Duration(seconds: 3),
    this.connectingStallThreshold = const Duration(seconds: 8),
  })  : _http = httpClient ?? http.Client(),
        _wsConnector = wsConnector ?? WebSocketChannel.connect,
        _usesCustomWsConnector = wsConnector != null;

  final http.Client _http;
  final PaWebSocketConnector _wsConnector;
  final bool _usesCustomWsConnector;
  final Duration wsConnectTimeout;
  final Duration httpTimeout;
  final Duration foregroundPingTimeout;
  final Duration connectingStallThreshold;
  final _framesCtrl = StreamController<Map<String, dynamic>>.broadcast();
  final _statusCtrl = StreamController<PaTransportStatus>.broadcast();
  final _rng = Random();

  PaTransportStatus _status = const PaTransportStatus(phase: PaConnectionPhase.idle);
  WebSocketChannel? _channel;
  StreamSubscription<dynamic>? _sub;
  Timer? _pingTimer;
  Timer? _reconnectTimer;
  Timer? _foregroundPongTimer;
  DateTime? _connectingStartedAt;

  int _connGen = 0;
  int _missedPongs = 0;
  int _retryDelayMs = 500;
  int _reconnectAttempts = 0;
  bool _stopped = true;
  bool _revoked = false;
  bool _foreground = true;
  bool _disposed = false;
  String _relayUrl = '';
  String _token = '';

  @override
  Stream<Map<String, dynamic>> get frames => _framesCtrl.stream;

  @override
  Stream<PaTransportStatus> get statusStream => _statusCtrl.stream;

  @override
  PaTransportStatus get currentStatus => _status;

  void _emitStatus(PaTransportStatus next) {
    if (_disposed) return;
    _status = next;
    _statusCtrl.add(next);
  }

  static String normalizeRelayBase(String raw) {
    var trimmed = raw.trim().replaceAll(RegExp(r'/+$'), '');
    if (trimmed.startsWith('wss://')) {
      trimmed = 'https://${trimmed.substring(6)}';
    } else if (trimmed.startsWith('ws://')) {
      trimmed = 'http://${trimmed.substring(5)}';
    }
    return trimmed;
  }

  static Uri buildWsUri(String relayUrl, String token) {
    final normalized = normalizeRelayBase(relayUrl);
    final base = Uri.parse(normalized);
    final scheme = base.scheme == 'https' ? 'wss' : 'ws';
    final pathPrefix = base.path.replaceAll(RegExp(r'/+$'), '');
    return base.replace(
      scheme: scheme,
      path: '$pathPrefix/ws/client',
      queryParameters: {'token': token},
    );
  }

  @override
  Future<void> connect({required String relayUrl, required String token}) async {
    if (_disposed) return;
    _reconnectTimer?.cancel();
    _reconnectTimer = null;
    _stopKeepalive();
    _relayUrl = normalizeRelayBase(relayUrl);
    _token = token.trim();
    _revoked = false;
    _retryDelayMs = 500;
    _reconnectAttempts = 0;
    if (_relayUrl.isEmpty || _token.isEmpty) {
      _stopped = true;
      _connGen += 1;
      await _closeCurrentSocket();
      _emitStatus(const PaTransportStatus(phase: PaConnectionPhase.idle));
      return;
    }
    _stopped = false;
    await _openSocket();
  }

  /// 重置退避延迟为 500ms 并立即以新连接代际发起重连，安全取代旧连接与挂起定时器
  @override
  Future<void> reconnectNow() async {
    if (_disposed || _stopped || _revoked || _relayUrl.isEmpty || _token.isEmpty) {
      return;
    }
    _reconnectTimer?.cancel();
    _reconnectTimer = null;
    _retryDelayMs = 500;
    _reconnectAttempts += 1;
    await _openSocket();
  }

  Future<void> _openSocket() async {
    if (_disposed || _stopped || _revoked || _relayUrl.isEmpty || _token.isEmpty) return;
    _reconnectTimer?.cancel();
    _reconnectTimer = null;
    _stopKeepalive();

    _connGen += 1;
    final myGen = _connGen;

    await _closeCurrentSocket();
    if (_disposed || _stopped || _revoked || myGen != _connGen) return;

    _connectingStartedAt = DateTime.now();
    _emitStatus(
      PaTransportStatus(
        phase: PaConnectionPhase.connecting,
        reconnectAttempts: _reconnectAttempts,
      ),
    );

    WebSocketChannel? channel;
    try {
      final uri = buildWsUri(_relayUrl, _token);
      channel = _wsConnector(uri);
      _channel = channel;
      await channel.ready.timeout(wsConnectTimeout);
      if (_disposed || _stopped || _revoked || myGen != _connGen) {
        try {
          await channel.sink
              .close(1000, 'superseded')
              .timeout(const Duration(milliseconds: 200));
        } catch (_) {
          // 忽略已被新连接取代的通道关闭异常或超时
        }
        if (identical(_channel, channel)) {
          _channel = null;
        }
        return;
      }

      _connectingStartedAt = null;
      _retryDelayMs = 500;
      _missedPongs = 0;
      _emitStatus(
        PaTransportStatus(
          phase: PaConnectionPhase.open,
          reconnectAttempts: _reconnectAttempts,
        ),
      );
      _startKeepalive(myGen);

      _sub = channel.stream.listen(
        (raw) {
          if (myGen != _connGen || _disposed) return;
          _missedPongs = 0;
          _foregroundPongTimer?.cancel();
          _foregroundPongTimer = null;
          try {
            final parsed = jsonDecode(raw.toString());
            if (parsed is Map) {
              final map = parsed.map((k, v) => MapEntry(k.toString(), v));
              if (map['type'] == 'pong') return;
              _framesCtrl.add(map);
            }
          } catch (_) {
            // 忽略畸形 JSON 帧
          }
        },
        onError: (Object err) {
          if (myGen != _connGen || _disposed) return;
          _handleDisconnect(
            myGen,
            error: sanitizeTransportError(err, secrets: [_token]),
          );
        },
        onDone: () {
          if (myGen != _connGen || _disposed) return;
          final code = channel?.closeCode;
          _handleDisconnect(myGen, closeCode: code);
        },
        cancelOnError: true,
      );
    } catch (err) {
      if (channel != null) {
        try {
          await channel.sink
              .close(
                1000,
                identical(_channel, channel) ? 'connect failed' : 'superseded',
              )
              .timeout(const Duration(milliseconds: 200));
        } catch (_) {
          // 握手失败后的 IOWebSocketChannel.sink.close 可能永不完成，超时保护避免卡死重连状态机
        }
      }
      if (myGen != _connGen || _disposed) return;
      final rawErrText = err.toString();
      var unauthorized = _looksLikeUnauthorizedHandshake(rawErrText);
      if (!unauthorized &&
          !_usesCustomWsConnector &&
          rawErrText.contains('was not upgraded to websocket')) {
        unauthorized = await _probeRelayTokenUnauthorized(myGen);
        if (myGen != _connGen || _disposed) return;
      }
      if (unauthorized) {
        _handleDisconnect(
          myGen,
          closeCode: 1008,
          error: '设备授权已失效或被撤销',
        );
        return;
      }
      _handleDisconnect(
        myGen,
        error: sanitizeTransportError(err, secrets: [_token]),
      );
    }
  }

  static bool _looksLikeUnauthorizedHandshake(String raw) {
    return RegExp(r'\b401\b|HTTP status code:\s*401|Unauthorized', caseSensitive: false)
        .hasMatch(raw);
  }

  /// 真实 WS 升级失败且 Dart WebSocketException 未携带 HTTP 状态码时，轻量探查 `/api/devices` 鉴别 401 吊销
  Future<bool> _probeRelayTokenUnauthorized(int myGen) async {
    if (_disposed || _stopped || myGen != _connGen || _relayUrl.isEmpty || _token.isEmpty) {
      return false;
    }
    try {
      final base = _relayUrl.replaceFirst(RegExp(r'/+$'), '');
      final uri = Uri.parse('$base/api/devices');
      final res = await _http.get(
        uri,
        headers: {'Authorization': 'Bearer $_token'},
      ).timeout(const Duration(seconds: 2));
      return res.statusCode == 401;
    } catch (_) {
      // 网络不可达或探活超时按普通断连退避重试，不误判为吊销
      return false;
    }
  }

  void _handleDisconnect(int myGen, {int? closeCode, String? error}) {
    if (myGen != _connGen || _disposed) return;
    _connectingStartedAt = null;
    _stopKeepalive();
    final sub = _sub;
    _sub = null;
    unawaited(sub?.cancel());
    _channel = null;

    if (closeCode == 1008) {
      _stopped = true;
      _revoked = true;
      _reconnectTimer?.cancel();
      _reconnectTimer = null;
      _emitStatus(
        PaTransportStatus(
          phase: PaConnectionPhase.closed,
          revoked: true,
          closeCode: closeCode,
          error: '设备授权已失效或被撤销',
          reconnectAttempts: _reconnectAttempts,
        ),
      );
      return;
    }

    int? scheduledDelayMs;
    if (!_stopped && !_revoked && _foreground && _relayUrl.isNotEmpty && _token.isNotEmpty) {
      final jitterFactor = 0.75 + _rng.nextDouble() * 0.5;
      scheduledDelayMs = (_retryDelayMs * jitterFactor).round().clamp(300, 12000);
      _retryDelayMs = (_retryDelayMs * 1.6).round().clamp(500, 10000);
      _reconnectTimer?.cancel();
      _reconnectTimer = Timer(Duration(milliseconds: scheduledDelayMs), () {
        _reconnectTimer = null;
        if (!_disposed && !_stopped && !_revoked && _foreground && myGen == _connGen) {
          _reconnectAttempts += 1;
          unawaited(_openSocket());
        }
      });
    }

    _emitStatus(
      PaTransportStatus(
        phase: PaConnectionPhase.closed,
        closeCode: closeCode,
        error: error,
        reconnectAttempts: _reconnectAttempts,
        nextRetryDelayMs: scheduledDelayMs,
      ),
    );
  }

  void _startKeepalive(int myGen) {
    _stopKeepalive();
    _pingTimer = Timer.periodic(const Duration(seconds: 15), (_) {
      if (_disposed || myGen != _connGen || !_foreground) return;
      if (_status.phase != PaConnectionPhase.open || _channel == null) return;
      if (_missedPongs >= 2) {
        final ch = _channel;
        final sub = _sub;
        _channel = null;
        _sub = null;
        unawaited(sub?.cancel());
        if (ch != null) {
          unawaited(
            ch.sink.close(1000, 'keepalive timeout').catchError((_) {
              // 忽略心跳超时关闭已失效连接时的异常
            }),
          );
        }
        _handleDisconnect(myGen, error: '心跳超时');
        return;
      }
      _missedPongs += 1;
      sendFrame({'type': 'ping', 'ts': DateTime.now().millisecondsSinceEpoch});
    });
  }

  void _stopKeepalive() {
    _pingTimer?.cancel();
    _pingTimer = null;
    _foregroundPongTimer?.cancel();
    _foregroundPongTimer = null;
    _missedPongs = 0;
  }

  Future<void> _closeCurrentSocket() async {
    final sub = _sub;
    _sub = null;
    await sub?.cancel();
    final ch = _channel;
    _channel = null;
    if (ch != null) {
      try {
        await ch.sink
            .close(1000, 'client reconnect')
            .timeout(const Duration(milliseconds: 200));
      } catch (_) {
        // 忽略已关闭连接或卡滞通道抛出的异常
      }
    }
  }

  @override
  Future<void> disconnect() async {
    _stopped = true;
    _token = '';
    _connGen += 1;
    _connectingStartedAt = null;
    _reconnectTimer?.cancel();
    _reconnectTimer = null;
    _retryDelayMs = 500;
    _reconnectAttempts = 0;
    _stopKeepalive();
    await _closeCurrentSocket();
    _emitStatus(const PaTransportStatus(phase: PaConnectionPhase.idle));
  }

  @override
  bool sendFrame(Map<String, dynamic> frame) {
    final ch = _channel;
    if (ch == null || _status.phase != PaConnectionPhase.open) return false;
    try {
      ch.sink.add(jsonEncode(frame));
      return true;
    } catch (_) {
      // 发送帧写入失败时返回 false，由上层感知断连或保留待发状态
      return false;
    }
  }

  @override
  void setForeground(bool visible) {
    _foreground = visible;
    if (_disposed) return;
    if (!visible) {
      // 切入后台后暂停退避重连与前台探测定时器，切回前台时立即唤醒重连
      _reconnectTimer?.cancel();
      _reconnectTimer = null;
      _foregroundPongTimer?.cancel();
      _foregroundPongTimer = null;
      return;
    }
    if (_stopped || _revoked || _relayUrl.isEmpty || _token.isEmpty) return;
    if (_status.phase == PaConnectionPhase.open) {
      final probeGen = _connGen;
      _foregroundPongTimer?.cancel();
      final sent = sendFrame({'type': 'ping', 'ts': DateTime.now().millisecondsSinceEpoch});
      if (!sent) {
        unawaited(reconnectNow());
        return;
      }
      _foregroundPongTimer = Timer(foregroundPingTimeout, () {
        _foregroundPongTimer = null;
        if (_disposed || !_foreground || _stopped || _revoked) return;
        if (probeGen != _connGen || _status.phase != PaConnectionPhase.open) return;
        unawaited(reconnectNow());
      });
      return;
    }
    if (_status.phase == PaConnectionPhase.connecting) {
      final startedAt = _connectingStartedAt;
      if (startedAt != null && DateTime.now().difference(startedAt) >= connectingStallThreshold) {
        unawaited(reconnectNow());
      }
      return;
    }
    if (_reconnectTimer != null ||
        _status.phase == PaConnectionPhase.closed ||
        _status.phase == PaConnectionPhase.idle) {
      unawaited(reconnectNow());
    }
  }

  Future<Map<String, dynamic>> _requestJson(
    String relayUrl,
    String method,
    String path, {
    String? token,
    Map<String, String>? extraHeaders,
    Map<String, dynamic>? body,
  }) async {
    final base = normalizeRelayBase(relayUrl);
    if (base.isEmpty) throw StateError('Relay 地址不能为空');
    final uri = Uri.parse('$base$path');
    final headers = <String, String>{
      'Content-Type': 'application/json',
      if (token != null && token.isNotEmpty) 'Authorization': 'Bearer $token',
      ...?extraHeaders,
    };
    final http.Response res;
    try {
      res = await (method == 'POST'
              ? _http.post(uri, headers: headers, body: jsonEncode(body ?? const {}))
              : _http.get(uri, headers: headers))
          .timeout(httpTimeout);
    } on TimeoutException catch (err) {
      throw TimeoutException(
        sanitizeTransportError(
          err.message ?? '请求超时',
          secrets: [?token, ...?extraHeaders?.values],
        ),
        err.duration,
      );
    } catch (err) {
      throw StateError(
        sanitizeTransportError(
          err,
          secrets: [?token, ...?extraHeaders?.values],
        ),
      );
    }
    dynamic decoded = <String, dynamic>{};
    if (res.body.isNotEmpty) {
      try {
        decoded = jsonDecode(res.body);
      } on FormatException {
        decoded = <String, dynamic>{};
      }
    }
    final map = decoded is Map
        ? decoded.map((k, v) => MapEntry(k.toString(), v))
        : <String, dynamic>{};
    if (res.statusCode < 200 || res.statusCode >= 300 || map['ok'] == false) {
      final rawMsg = map['error']?.toString() ?? 'HTTP ${res.statusCode}';
      throw StateError(
        sanitizeTransportError(
          rawMsg,
          secrets: [?token, ...?extraHeaders?.values],
        ),
      );
    }
    return map;
  }

  final Map<String, String> _claimSecrets = {};

  @override
  Future<({String pairId, String verifyCode, String expiresAt})> claimPair({
    required String relayUrl,
    required String deviceId,
    required String deviceName,
    String? pairId,
    String? pairCode,
  }) async {
    final data = await _requestJson(
      relayUrl,
      'POST',
      '/api/pair/claim',
      body: {
        if (pairId != null && pairId.isNotEmpty) 'pairId': pairId,
        if (pairCode != null && pairCode.isNotEmpty) 'pairCode': pairCode,
        'deviceId': deviceId,
        'deviceName': deviceName,
        'role': 'client',
        'platform': 'android',
      },
    );
    final claimedPairId = data['pairId']?.toString() ?? '';
    final secret = data['claimSecret']?.toString() ?? '';
    if (claimedPairId.isNotEmpty && secret.isNotEmpty) {
      _claimSecrets[claimedPairId] = secret;
    }
    return (
      pairId: claimedPairId,
      verifyCode: data['verifyCode']?.toString() ?? '',
      expiresAt: data['expiresAt']?.toString() ?? '',
    );
  }

  @override
  Future<({String status, String? deviceToken, String? deviceId})> readPairStatus({
    required String relayUrl,
    required String pairId,
    required String deviceId,
  }) async {
    final q = 'pairId=${Uri.encodeQueryComponent(pairId)}&deviceId=${Uri.encodeQueryComponent(deviceId)}';
    final secret = _claimSecrets[pairId];
    final data = await _requestJson(
      relayUrl,
      'GET',
      '/api/pair/status?$q',
      extraHeaders: secret != null && secret.isNotEmpty
          ? {'X-Equaxis-Claim-Secret': secret}
          : null,
    );
    final status = data['status']?.toString() ?? 'pending';
    if (status == 'approved' || status == 'consumed' || status == 'rejected' || status == 'expired') {
      _claimSecrets.remove(pairId);
    }
    return (
      status: status,
      deviceToken: data['deviceToken']?.toString(),
      deviceId: data['deviceId']?.toString(),
    );
  }

  @override
  Future<PaPairingTicket> createPairTicket({
    required String relayUrl,
    required String token,
    required String deviceId,
  }) async {
    final data = await _requestJson(
      relayUrl,
      'POST',
      '/api/pair/create',
      token: token,
      body: {'createdByDeviceId': deviceId},
    );
    return PaPairingTicket.fromJson(data);
  }

  @override
  Future<void> approvePair({
    required String relayUrl,
    required String token,
    required String pairId,
  }) async {
    await _requestJson(
      relayUrl,
      'POST',
      '/api/pair/approve',
      token: token,
      body: {'pairId': pairId},
    );
  }

  @override
  Future<void> rejectPair({
    required String relayUrl,
    required String token,
    required String pairId,
  }) async {
    await _requestJson(
      relayUrl,
      'POST',
      '/api/pair/reject',
      token: token,
      body: {'pairId': pairId},
    );
  }

  @override
  Future<({List<PaAuthorizedDevice> devices, List<PaPendingPairRequest> pendingPairs})> listDevices({
    required String relayUrl,
    required String token,
  }) async {
    final data = await _requestJson(relayUrl, 'GET', '/api/devices', token: token);
    final devicesRaw = data['devices'] is List ? data['devices'] as List : const [];
    final pairsRaw = data['pendingPairs'] is List ? data['pendingPairs'] as List : const [];
    return (
      devices: devicesRaw
          .whereType<Map>()
          .map((e) => PaAuthorizedDevice.fromJson(e.map((k, v) => MapEntry(k.toString(), v))))
          .toList(),
      pendingPairs: pairsRaw
          .whereType<Map>()
          .map((e) => PaPendingPairRequest.fromJson(e.map((k, v) => MapEntry(k.toString(), v))))
          .toList(),
    );
  }

  @override
  Future<void> revokeDevice({
    required String relayUrl,
    required String token,
    required String deviceId,
  }) async {
    await _requestJson(
      relayUrl,
      'POST',
      '/api/devices/revoke',
      token: token,
      body: {'deviceId': deviceId},
    );
  }

  @override
  void dispose() {
    _disposed = true;
    _stopped = true;
    _reconnectTimer?.cancel();
    _stopKeepalive();
    unawaited(_closeCurrentSocket());
    unawaited(_framesCtrl.close());
    unawaited(_statusCtrl.close());
    _http.close();
  }
}
