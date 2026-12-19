import 'dart:async';
import 'dart:convert';
import 'dart:math';
import 'package:http/http.dart' as http;
import 'package:web_socket_channel/web_socket_channel.dart';
import '../models/pa_protocol.dart';

enum PaConnectionPhase { idle, connecting, open, closed }

class PaTransportStatus {
  const PaTransportStatus({
    required this.phase,
    this.revoked = false,
    this.closeCode,
    this.error,
  });

  final PaConnectionPhase phase;
  final bool revoked;
  final int? closeCode;
  final String? error;
}

/// PA 传输层接口，方便单元测试注入内存 Fake 传输实现
abstract class PaTransportClient {
  Stream<Map<String, dynamic>> get frames;
  Stream<PaTransportStatus> get statusStream;
  PaTransportStatus get currentStatus;

  Future<void> connect({required String relayUrl, required String token});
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

/// 默认基于 HTTP + WebSocket 的 PA Relay 客户端（含 15s 前台保活与抖动退避重连）
class DefaultPaTransportClient implements PaTransportClient {
  DefaultPaTransportClient({http.Client? httpClient})
      : _http = httpClient ?? http.Client();

  final http.Client _http;
  final _framesCtrl = StreamController<Map<String, dynamic>>.broadcast();
  final _statusCtrl = StreamController<PaTransportStatus>.broadcast();
  final _rng = Random();

  PaTransportStatus _status = const PaTransportStatus(phase: PaConnectionPhase.idle);
  WebSocketChannel? _channel;
  StreamSubscription<dynamic>? _sub;
  Timer? _pingTimer;
  Timer? _reconnectTimer;

  int _connGen = 0;
  int _missedPongs = 0;
  int _retryDelayMs = 500;
  bool _stopped = true;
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
    _relayUrl = normalizeRelayBase(relayUrl);
    _token = token.trim();
    if (_relayUrl.isEmpty || _token.isEmpty) {
      _emitStatus(const PaTransportStatus(phase: PaConnectionPhase.idle));
      return;
    }
    _stopped = false;
    await _openSocket();
  }

  Future<void> _openSocket() async {
    if (_disposed || _stopped || _relayUrl.isEmpty || _token.isEmpty) return;
    _reconnectTimer?.cancel();
    _reconnectTimer = null;
    _stopKeepalive();

    _connGen += 1;
    final myGen = _connGen;

    await _closeCurrentSocket();
    if (_disposed || _stopped || myGen != _connGen) return;

    _emitStatus(const PaTransportStatus(phase: PaConnectionPhase.connecting));

    try {
      final uri = buildWsUri(_relayUrl, _token);
      final channel = WebSocketChannel.connect(uri);
      _channel = channel;
      await channel.ready;
      if (_disposed || _stopped || myGen != _connGen) {
        try {
          await channel.sink.close(1000, 'superseded');
        } catch (_) {
          // 忽略已被新连接取代的通道关闭异常
        }
        return;
      }

      _retryDelayMs = 500;
      _missedPongs = 0;
      _emitStatus(const PaTransportStatus(phase: PaConnectionPhase.open));
      _startKeepalive(myGen);

      _sub = channel.stream.listen(
        (raw) {
          if (myGen != _connGen || _disposed) return;
          _missedPongs = 0;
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
          _handleDisconnect(myGen, error: err.toString());
        },
        onDone: () {
          if (myGen != _connGen || _disposed) return;
          final code = channel.closeCode;
          _handleDisconnect(myGen, closeCode: code);
        },
        cancelOnError: true,
      );
    } catch (err) {
      if (myGen != _connGen || _disposed) return;
      _handleDisconnect(myGen, error: err.toString());
    }
  }

  void _handleDisconnect(int myGen, {int? closeCode, String? error}) {
    if (myGen != _connGen || _disposed) return;
    _stopKeepalive();
    _sub?.cancel();
    _sub = null;
    _channel = null;

    if (closeCode == 1008) {
      _stopped = true;
      _emitStatus(
        PaTransportStatus(
          phase: PaConnectionPhase.closed,
          revoked: true,
          closeCode: closeCode,
          error: '设备授权已失效或被撤销',
        ),
      );
      return;
    }

    _emitStatus(
      PaTransportStatus(
        phase: PaConnectionPhase.closed,
        closeCode: closeCode,
        error: error,
      ),
    );

    if (_stopped || !_foreground) return;
    final jitterFactor = 0.75 + _rng.nextDouble() * 0.5;
    final delayMs = (_retryDelayMs * jitterFactor).round().clamp(300, 12000);
    _retryDelayMs = (_retryDelayMs * 1.6).round().clamp(500, 10000);
    _reconnectTimer = Timer(Duration(milliseconds: delayMs), () {
      if (!_disposed && !_stopped && myGen == _connGen) {
        unawaited(_openSocket());
      }
    });
  }

  void _startKeepalive(int myGen) {
    _stopKeepalive();
    _pingTimer = Timer.periodic(const Duration(seconds: 15), (_) {
      if (_disposed || myGen != _connGen || !_foreground) return;
      if (_status.phase != PaConnectionPhase.open || _channel == null) return;
      if (_missedPongs >= 2) {
        unawaited(_closeCurrentSocket());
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
        await ch.sink.close(1000, 'client reconnect');
      } catch (_) {
        // 忽略已关闭连接抛出的异常
      }
    }
  }

  @override
  Future<void> disconnect() async {
    _stopped = true;
    _connGen += 1;
    _reconnectTimer?.cancel();
    _reconnectTimer = null;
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
      return false;
    }
  }

  @override
  void setForeground(bool visible) {
    _foreground = visible;
    if (!visible || _stopped || _disposed) return;
    if (_status.phase == PaConnectionPhase.open) {
      sendFrame({'type': 'ping', 'ts': DateTime.now().millisecondsSinceEpoch});
    } else if (_status.phase == PaConnectionPhase.closed ||
        _status.phase == PaConnectionPhase.idle) {
      unawaited(_openSocket());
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
    final res = method == 'POST'
        ? await _http.post(uri, headers: headers, body: jsonEncode(body ?? const {}))
        : await _http.get(uri, headers: headers);
    final decoded = res.body.isNotEmpty ? jsonDecode(res.body) : <String, dynamic>{};
    final map = decoded is Map
        ? decoded.map((k, v) => MapEntry(k.toString(), v))
        : <String, dynamic>{};
    if (res.statusCode < 200 || res.statusCode >= 300 || map['ok'] == false) {
      throw StateError(map['error']?.toString() ?? 'HTTP ${res.statusCode}');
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
