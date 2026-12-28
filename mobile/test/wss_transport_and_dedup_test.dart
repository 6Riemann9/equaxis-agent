import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'package:equaxis_mobile/models/pa_protocol.dart';
import 'package:equaxis_mobile/state/pa_controller.dart';
import 'package:equaxis_mobile/storage/local_store.dart';
import 'package:equaxis_mobile/transport/pa_transport.dart';
import 'package:equaxis_mobile/transport/stream_seq_guard.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:web_socket_channel/web_socket_channel.dart';
import 'pa_protocol_and_controller_test.dart';

class _HangingHttpClient extends http.BaseClient {
  @override
  Future<http.StreamedResponse> send(http.BaseRequest request) {
    return Completer<http.StreamedResponse>().future;
  }
}

class _ControlledWebSocketSink implements WebSocketSink {
  _ControlledWebSocketSink(this._owner);
  final _ControlledWebSocketChannel _owner;
  final List<dynamic> sent = [];
  int closeCalls = 0;
  int? lastCloseCode;
  String? lastCloseReason;
  final _done = Completer<void>();

  @override
  void add(dynamic data) {
    sent.add(data);
  }

  @override
  void addError(Object error, [StackTrace? stackTrace]) {}

  @override
  Future<void> addStream(Stream<dynamic> stream) async {
    await for (final item in stream) {
      sent.add(item);
    }
  }

  @override
  Future<void> close([int? closeCode, String? closeReason]) async {
    closeCalls += 1;
    lastCloseCode = closeCode;
    lastCloseReason = closeReason;
    _owner.closedByClient = true;
    if (!_done.isCompleted) _done.complete();
  }

  @override
  Future<void> get done => _done.future;
}

class _ControlledWebSocketChannel implements WebSocketChannel {
  _ControlledWebSocketChannel({bool autoReady = true}) {
    _sink = _ControlledWebSocketSink(this);
    if (autoReady) {
      _ready.complete();
    }
  }

  final _incoming = StreamController<dynamic>.broadcast();
  final _ready = Completer<void>();
  late final _ControlledWebSocketSink _sink;
  int? _closeCode;
  String? _closeReason;
  bool closedByClient = false;

  void completeReady() {
    if (!_ready.isCompleted) _ready.complete();
  }

  void failReady(Object error) {
    if (!_ready.isCompleted) _ready.completeError(error);
  }

  void emitServerJson(Map<String, dynamic> frame) {
    if (!_incoming.isClosed) _incoming.add(jsonEncode(frame));
  }

  Future<void> closeFromServer({int? code, String? reason}) async {
    _closeCode = code;
    _closeReason = reason;
    if (!_incoming.isClosed) {
      await _incoming.close();
    }
  }

  @override
  int? get closeCode => _closeCode;

  @override
  String? get closeReason => _closeReason;

  @override
  String? get protocol => null;

  @override
  Future<void> get ready => _ready.future;

  @override
  WebSocketSink get sink => _sink;

  @override
  Stream<dynamic> get stream => _incoming.stream;

  @override
  dynamic noSuchMethod(Invocation invocation) => super.noSuchMethod(invocation);
}

void main() {
  group('StreamSeqDeduplicator 跨重连流式去重', () {
    test('按 (nodeId, sessionId, streamId, seq) 单调递增去重，streamId 轮换重置游标且隔离多节点', () {
      final guard = StreamSeqDeduplicator(maxEntries: 3);

      // 缺少标识字段时放行不误杀
      expect(guard.acceptStreamSeq('', 'st_1', 1), isTrue);
      expect(guard.acceptStreamSeq('s1', '', 1), isTrue);
      expect(guard.acceptStreamSeq('s1', 'st_1', null), isTrue);

      // 同 streamId 单调递增去重
      expect(guard.acceptStreamSeq('s1', 'st_1', 1, nodeId: 'n1'), isTrue);
      expect(guard.acceptStreamSeq('s1', 'st_1', 1, nodeId: 'n1'), isFalse);
      expect(guard.acceptStreamSeq('s1', 'st_1', 0, nodeId: 'n1'), isFalse);
      expect(guard.acceptStreamSeq('s1', 'st_1', 50, nodeId: 'n1'), isTrue);

      // 跨节点同名 sessionId 严格隔离
      expect(guard.acceptStreamSeq('s1', 'st_1', 1, nodeId: 'n2'), isTrue);
      expect(guard.acceptStreamSeq('s1', 'st_1', 1, nodeId: 'n2'), isFalse);

      // 桌面重启会话生成新 streamId 且 seq 从 1 重新计数：必须放行并更新游标（不可卡在旧 lastSeq=50）
      expect(guard.acceptStreamSeq('s1', 'st_2', 1, nodeId: 'n1'), isTrue);
      expect(guard.cursorFor('s1', nodeId: 'n1'), (streamId: 'st_2', lastSeq: 1));
      expect(guard.acceptStreamSeq('s1', 'st_2', 1, nodeId: 'n1'), isFalse);
      expect(guard.acceptStreamSeq('s1', 'st_2', 2, nodeId: 'n1'), isTrue);

      // LRU 有界容量淘汰最久未访问键
      expect(guard.acceptStreamSeq('s2', 'st_a', 1, nodeId: 'n1'), isTrue);
      expect(guard.acceptStreamSeq('s3', 'st_b', 1, nodeId: 'n1'), isTrue);
      expect(guard.trackedSessionCount, 3);
      expect(guard.cursorFor('s1', nodeId: 'n2'), isNull);

      // clearNode / resetSession / reset 行为准确
      guard.resetSession('s2', nodeId: 'n1');
      expect(guard.cursorFor('s2', nodeId: 'n1'), isNull);
      guard.clearNode('n1');
      expect(guard.trackedSessionCount, 0);
      expect(guard.acceptStreamSeq('s1', 'st_2', 1, nodeId: 'n1'), isTrue);
      guard.reset();
      expect(guard.trackedSessionCount, 0);
    });
  });

  group('DefaultPaTransportClient 加密 WSS 重连、前台唤醒与防双连', () {
    test('reconnectNow 递增代际安全取代挂起握手，迟到旧连接被关闭且绝不产生双连接', () async {
      final created = <_ControlledWebSocketChannel>[];
      final transport = DefaultPaTransportClient(
        wsConnector: (_) {
          final ch = _ControlledWebSocketChannel(autoReady: false);
          created.add(ch);
          return ch;
        },
      );
      addTearDown(transport.dispose);

      // 1) 初次连接握手挂起在 gen=1
      final firstConnect = transport.connect(relayUrl: 'https://relay.example.com', token: 'tok_1');
      await pumpEventQueue();
      expect(created.length, 1);
      expect(transport.currentStatus.phase, PaConnectionPhase.connecting);

      // 2) 用户触发 reconnectNow -> 立刻以 gen=2 建立新连接，取代 gen=1
      final reconnectFut = transport.reconnectNow();
      await pumpEventQueue();
      expect(created.length, 2);
      expect(created[0].closedByClient, isTrue);

      // 3) gen=2 握手成功，随后 gen=1 的迟到 ready 才 resolve -> gen=1 被二次关闭，不覆盖 gen=2
      created[1].completeReady();
      await reconnectFut;
      expect(transport.currentStatus.phase, PaConnectionPhase.open);
      expect(transport.currentStatus.reconnectAttempts, 1);

      created[0].completeReady();
      await firstConnect;
      await pumpEventQueue();
      expect(transport.currentStatus.phase, PaConnectionPhase.open);

      // 只有 gen=2 的帧会被投递，gen=1 残余帧被严格屏蔽
      final receivedFrames = <Map<String, dynamic>>[];
      final sub = transport.frames.listen(receivedFrames.add);
      addTearDown(sub.cancel);

      created[0].emitServerJson({'type': 'fleet_state', 'from': 'stale_gen1'});
      created[1].emitServerJson({'type': 'fleet_state', 'from': 'active_gen2'});
      await pumpEventQueue();

      expect(receivedFrames.length, 1);
      expect(receivedFrames.first['from'], 'active_gen2');
      expect(transport.sendFrame({'type': 'ping'}), isTrue);
      expect((created[1].sink as _ControlledWebSocketSink).sent.length, 1);
      expect((created[0].sink as _ControlledWebSocketSink).sent, isEmpty);
    });

    test('reconnectNow 重置退避延迟为 500ms；切回前台 setForeground(true) 立即唤醒重连；1008 吊销拒绝重连', () async {
      final created = <_ControlledWebSocketChannel>[];
      var shouldFailReady = true;
      final transport = DefaultPaTransportClient(
        wsConnector: (_) {
          final ch = _ControlledWebSocketChannel(autoReady: false);
          created.add(ch);
          if (shouldFailReady) {
            scheduleMicrotask(() => ch.failReady(StateError('network unreachable')));
          } else {
            scheduleMicrotask(ch.completeReady);
          }
          return ch;
        },
      );
      addTearDown(transport.dispose);

      // 1) 初始连接失败触发退避，记录退避状态
      await transport.connect(relayUrl: 'https://relay.example.com', token: 'tok_backoff');
      await pumpEventQueue();
      expect(transport.currentStatus.phase, PaConnectionPhase.closed);
      final firstDelay = transport.currentStatus.nextRetryDelayMs;
      expect(firstDelay, isNotNull);

      // 切后台会暂停退避定时器；再切回前台立即唤醒重连（不需要等待长退避）
      transport.setForeground(false);
      shouldFailReady = false;
      final beforeWakeCount = created.length;
      transport.setForeground(true);
      await pumpEventQueue();
      expect(created.length, beforeWakeCount + 1);
      expect(transport.currentStatus.phase, PaConnectionPhase.open);

      // 2) 在退避等待期间触发 reconnectNow 必须把下次退避重置回 ~500ms 区间（300..650ms）
      shouldFailReady = true;
      await created.last.closeFromServer(code: 1006);
      await pumpEventQueue();
      expect(transport.currentStatus.phase, PaConnectionPhase.closed);

      await transport.reconnectNow();
      await pumpEventQueue();
      expect(transport.currentStatus.phase, PaConnectionPhase.closed);
      expect(transport.currentStatus.nextRetryDelayMs, inInclusiveRange(300, 650));

      // 3) 恢复连接后收到 1008 吊销 -> revoked=true，reconnectNow 与 setForeground(true) 均不得重连
      shouldFailReady = false;
      await transport.reconnectNow();
      await pumpEventQueue();
      expect(transport.currentStatus.phase, PaConnectionPhase.open);

      await created.last.closeFromServer(code: 1008, reason: 'device_revoked');
      await pumpEventQueue();
      expect(transport.currentStatus.revoked, isTrue);
      final countAtRevoke = created.length;

      await transport.reconnectNow();
      transport.setForeground(true);
      await pumpEventQueue();
      expect(created.length, countAtRevoke);
    });

    test('真实本地环回 WebSocket Server 建连、断连与 reconnectNow 恢复验证', () async {
      final server = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
      final sockets = <WebSocket>[];
      final serverSub = server.listen((HttpRequest req) async {
        final ws = await WebSocketTransformer.upgrade(req);
        sockets.add(ws);
        ws.add(jsonEncode({'type': 'fleet_state', 'nodes': [], 'offlineQueue': []}));
      });
      addTearDown(() async {
        for (final s in sockets) {
          await s.close();
        }
        await serverSub.cancel();
        await server.close(force: true);
      });

      final transport = DefaultPaTransportClient();
      addTearDown(transport.dispose);

      final frames = <Map<String, dynamic>>[];
      final fSub = transport.frames.listen(frames.add);
      addTearDown(fSub.cancel);

      final url = 'http://127.0.0.1:${server.port}';
      await transport.connect(relayUrl: url, token: 'eqdv_loopback');
      await Future<void>.delayed(const Duration(milliseconds: 50));
      expect(transport.currentStatus.phase, PaConnectionPhase.open);
      expect(frames.length, 1);
      expect(sockets.length, 1);

      // 服务端主动断开后，立即调用 reconnectNow 应建立第 2 条真实环回连接并再次收到帧
      await sockets.first.close(1001, 'restart');
      await Future<void>.delayed(const Duration(milliseconds: 40));
      await transport.reconnectNow();
      await Future<void>.delayed(const Duration(milliseconds: 60));

      expect(transport.currentStatus.phase, PaConnectionPhase.open);
      expect(sockets.length, 2);
      expect(frames.length, 2);
    });

    test('M2: 真实环回 WS 握手 502/401 失败时 error 必须脱敏零泄露 token，且 401 触发 revoked 停止无效重连 (PA-01)', () async {
      final server = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
      var statusCodeToReturn = 502;
      var hits = 0;
      final sub = server.listen((req) async {
        hits += 1;
        req.response.statusCode = statusCodeToReturn;
        req.response.write('rejected');
        await req.response.close();
      });
      addTearDown(() async {
        await sub.cancel();
        await server.close(force: true);
      });

      final secretToken = 'eqdv_SUPER_SECRET_TOKEN_987654321';
      final transport = DefaultPaTransportClient();
      addTearDown(transport.dispose);

      // 1) 502 握手失败 -> error 必须脱敏，不得包含明文 token
      await transport.connect(relayUrl: 'http://127.0.0.1:${server.port}', token: secretToken);
      await Future<void>.delayed(const Duration(milliseconds: 50));
      expect(transport.currentStatus.phase, PaConnectionPhase.closed);
      expect(transport.currentStatus.revoked, isFalse);
      final err502 = transport.currentStatus.error ?? '';
      expect(err502, isNotEmpty);
      expect(err502, isNot(contains(secretToken)), reason: '传输错误不得泄露明文 deviceToken');
      expect(err502, isNot(contains('token=eqdv_')), reason: '传输错误不得泄露 query token');

      // 2) 401 Unauthorized -> 识别为吊销/凭据失效，不再安排退避重试且 error 脱敏
      statusCodeToReturn = 401;
      await transport.reconnectNow();
      await Future<void>.delayed(const Duration(milliseconds: 50));
      expect(transport.currentStatus.phase, PaConnectionPhase.closed);
      expect(transport.currentStatus.revoked, isTrue, reason: 'HTTP 401 必须触发 revoked 停止无效重试');
      expect(transport.currentStatus.nextRetryDelayMs, isNull);
      expect(transport.currentStatus.error ?? '', isNot(contains(secretToken)));
      final hitsAfter401 = hits;
      await transport.reconnectNow();
      await Future<void>.delayed(const Duration(milliseconds: 50));
      expect(hits, hitsAfter401, reason: '401 吊销后 reconnectNow 不得继续重连');
    });

    test('wsConnectTimeout 与 httpTimeout 防止弱网黑洞握手与配对 HTTP 请求永久挂死', () async {
      final created = <_ControlledWebSocketChannel>[];
      final transport = DefaultPaTransportClient(
        httpClient: _HangingHttpClient(),
        wsConnectTimeout: const Duration(milliseconds: 45),
        httpTimeout: const Duration(milliseconds: 45),
        wsConnector: (_) {
          final ch = _ControlledWebSocketChannel(autoReady: false);
          created.add(ch);
          return ch;
        },
      );
      addTearDown(transport.dispose);

      // 1) channel.ready 永久挂起 -> 到达 wsConnectTimeout 后关闭挂起连接、转入 closed 并排程退避
      await transport.connect(relayUrl: 'https://relay.example.com', token: 'tok_timeout');
      await pumpEventQueue();
      expect(created.length, 1);
      expect(created.first.closedByClient, isTrue);
      expect(transport.currentStatus.phase, PaConnectionPhase.closed);
      expect(transport.currentStatus.error, isNotNull);

      // 2) HTTP 请求永久挂起 -> 到达 httpTimeout 抛出 TimeoutException
      await expectLater(
        transport.claimPair(
          relayUrl: 'https://relay.example.com',
          deviceId: 'dev_1',
          deviceName: 'Phone',
          pairCode: '123456',
        ),
        throwsA(isA<TimeoutException>()),
      );
    });

    test('setForeground(true) 检测卡滞 connecting 并触发重连；open 态 ping 无 pong 超时自动重连、收到 pong 则保持连接', () async {
      final created = <_ControlledWebSocketChannel>[];
      var autoReady = false;
      final transport = DefaultPaTransportClient(
        wsConnectTimeout: const Duration(seconds: 5),
        connectingStallThreshold: const Duration(milliseconds: 25),
        foregroundPingTimeout: const Duration(milliseconds: 45),
        wsConnector: (_) {
          final ch = _ControlledWebSocketChannel(autoReady: autoReady);
          created.add(ch);
          return ch;
        },
      );
      addTearDown(transport.dispose);

      // 1) 卡在 connecting 超过 connectingStallThreshold，切回前台立刻放弃旧握手重连
      unawaited(transport.connect(relayUrl: 'https://relay.example.com', token: 'tok_fg'));
      await pumpEventQueue();
      expect(transport.currentStatus.phase, PaConnectionPhase.connecting);
      expect(created.length, 1);

      transport.setForeground(false);
      await Future<void>.delayed(const Duration(milliseconds: 40));
      autoReady = true;
      transport.setForeground(true);
      await pumpEventQueue();
      expect(created.length, 2);
      expect(created[0].closedByClient, isTrue);
      expect(transport.currentStatus.phase, PaConnectionPhase.open);

      // 2) open 态切回前台：发 ping 且在超时前收到 pong -> 保持原连接不重连
      final activeSink = created[1].sink as _ControlledWebSocketSink;
      activeSink.sent.clear();
      transport.setForeground(false);
      transport.setForeground(true);
      await pumpEventQueue();
      expect(activeSink.sent.any((raw) => raw.toString().contains('"ping"')), isTrue);
      created[1].emitServerJson({'type': 'pong'});
      await Future<void>.delayed(const Duration(milliseconds: 70));
      expect(created.length, 2, reason: '收到 pong 后不应触发无谓重连');

      // 3) open 态切回前台：发 ping 但对端假死不回 pong -> 超过 foregroundPingTimeout 自动重连
      transport.setForeground(false);
      transport.setForeground(true);
      await Future<void>.delayed(const Duration(milliseconds: 80));
      expect(created.length, 3, reason: '假死连接未回 pong 必须自动触发重连');
      expect(created[1].closedByClient, isTrue);
    });
  });

  group('PaController 断连查询清理、重连自动刷新与跨重连流式去重', () {
    test('断连清空 diffLoading/filesLoading/fileContent.loading；重连自动刷新节点状态与会话并去重回放流事件', () async {
      final store = PaLocalStore(MemoryKvBackend());
      await store.saveRelayUrl('https://relay.local');
      await store.saveToken('eqdv_resilience');

      final transport = FakePaTransportClient();
      final ctrl = PaController(store: store, transport: transport);
      addTearDown(ctrl.dispose);

      transport.emitFrame({
        'type': 'fleet_state',
        'nodes': [
          {
            'nodeId': 'win-1',
            'name': '工作站',
            'platform': 'win32',
            'online': true,
            'projects': [
              {'name': 'equaxis', 'path': 'C:/work/equaxis'},
            ],
          },
        ],
        'offlineQueue': [],
      });
      await pumpEventQueue();

      // 启动多个远程只读查询，均处于 loading 状态
      ctrl.loadDiff();
      ctrl.loadDiffFile('lib/main.dart', staged: false);
      ctrl.loadFiles(dirPath: 'lib');
      ctrl.loadFileContent('lib/main.dart');
      expect(ctrl.diffLoading, isTrue);
      expect(ctrl.diffPatchFor('lib/main.dart', staged: false)?.loading, isTrue);
      expect(ctrl.filesLoading, isTrue);
      expect(ctrl.fileContent.loading, isTrue);

      // 模拟 WSS 意外断开 -> 全部 pending loading 必须立即结束，不得永久卡在转圈态
      transport.emitStatus(const PaTransportStatus(phase: PaConnectionPhase.closed, error: 'reset'));
      await pumpEventQueue();
      expect(ctrl.diffLoading, isFalse);
      expect(ctrl.diffPatchFor('lib/main.dart', staged: false)?.loading, isFalse);
      expect(ctrl.diffPatchFor('lib/main.dart', staged: false)?.error, isNotEmpty);
      expect(ctrl.filesLoading, isFalse);
      expect(ctrl.fileContent.loading, isFalse);
      expect(ctrl.fileContent.error, isNotEmpty);

      // 模拟断线前已有活跃会话与流序号 seq=1..2
      transport.emitStatus(const PaTransportStatus(phase: PaConnectionPhase.open));
      await pumpEventQueue();
      await ctrl.selectSession(
        const PaSessionSummary(
          sessionId: 'sess_stream',
          sessionFile: 'sess_stream.jsonl',
          cwd: 'C:/work/equaxis',
          title: '流式测试',
          preview: '',
          updatedAt: '2026-12-20T00:00:00Z',
          isRunning: true,
          status: 'running',
          pendingApprovalCount: 0,
        ),
      );
      transport.emitFrame({
        'type': 'node_events',
        'nodeId': 'win-1',
        'events': [
          {
            'type': 'text_delta',
            'sessionId': 'sess_stream',
            'streamId': 'st_old',
            'seq': 1,
            'messageId': 'm_1',
            'delta': 'Hello ',
          },
          {
            'type': 'text_delta',
            'sessionId': 'sess_stream',
            'streamId': 'st_old',
            'seq': 2,
            'messageId': 'm_1',
            'delta': 'WSS',
          },
        ],
      });
      await pumpEventQueue();
      expect(ctrl.visibleMessages.last.text, 'Hello WSS');

      // 再次断线并重连 -> 控制器自动发 get_status + list_sessions + resume_session
      transport.sentFrames.clear();
      transport.emitStatus(const PaTransportStatus(phase: PaConnectionPhase.closed));
      transport.emitStatus(const PaTransportStatus(phase: PaConnectionPhase.open));
      await pumpEventQueue();

      expect(transport.sentFrames.any((f) => f['action'] == 'get_status'), isTrue);
      expect(transport.sentFrames.any((f) => f['action'] == 'list_sessions'), isTrue);
      final resumeReq = transport.sentFrames.firstWhere((f) => f['action'] == 'resume_session');
      expect(resumeReq['payload']?['streamId'], 'st_old');
      expect(resumeReq['payload']?['lastSeq'], 2);

      // resume_session 回放包含重复 seq=1,2 与增量 seq=3 -> 重复增量必须被 StreamSeqDeduplicator 过滤
      transport.emitFrame({
        'type': 'cmd_result',
        'cmdId': resumeReq['cmdId'],
        'nodeId': 'win-1',
        'action': 'resume_session',
        'ok': true,
        'data': {
          'sessionId': 'sess_stream',
          'streamId': 'st_old',
          'events': [
            {'type': 'text_delta', 'seq': 1, 'messageId': 'm_1', 'delta': 'Hello '},
            {'type': 'text_delta', 'seq': 2, 'messageId': 'm_1', 'delta': 'WSS'},
            {'type': 'text_delta', 'seq': 3, 'messageId': 'm_1', 'delta': '!'},
          ],
        },
      });
      await pumpEventQueue();
      expect(ctrl.visibleMessages.last.text, 'Hello WSS!');

      // 桌面端重启流实例切换为新 streamId（seq 回到 1）-> 不得因旧 lastSeq=3 被误丢弃
      transport.emitFrame({
        'type': 'node_events',
        'nodeId': 'win-1',
        'events': [
          {
            'type': 'text_delta',
            'sessionId': 'sess_stream',
            'streamId': 'st_new',
            'seq': 1,
            'messageId': 'm_1',
            'delta': ' ok',
          },
        ],
      });
      await pumpEventQueue();
      expect(ctrl.visibleMessages.last.text, 'Hello WSS! ok');
    });
  });
}
