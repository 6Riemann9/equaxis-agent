import 'package:equaxis_mobile/transport/rtc_channel.dart';
import 'package:flutter_test/flutter_test.dart';

class _FakeRtcAdapter implements PaRtcPeerAdapter {
  _FakeRtcAdapter({this.offerPayload});
  final Map<String, dynamic>? offerPayload;
  final List<Map<String, dynamic>> sentFrames = [];
  String? appliedAnswerConnGen;
  int closedCount = 0;

  @override
  Future<Map<String, dynamic>?> createOffer(String connGen) async => offerPayload;

  @override
  Future<void> applyAnswer(String connGen, Map<String, dynamic> sdp) async {
    appliedAnswerConnGen = connGen;
  }

  @override
  Future<void> addCandidate(String connGen, Map<String, dynamic> candidate) async {}

  @override
  bool sendDataFrame(Map<String, dynamic> frame) {
    sentFrames.add(frame);
    return true;
  }

  @override
  Future<void> close() async {
    closedCount += 1;
  }
}

void main() {
  test('2.5s 握手超时自动静默回退 WSS 且审批强禁直连', () async {
    final adapter = _FakeRtcAdapter(offerPayload: {'type': 'offer', 'sdp': 'v=0...'});
    final rtc = PaRtcChannel(
      adapter: adapter,
      handshakeTimeout: const Duration(milliseconds: 40),
    );
    addTearDown(rtc.dispose);

    final signals = <Map<String, dynamic>>[];
    await rtc.startNegotiation(
      nodeId: 'win-1',
      targetDeviceId: 'dev-win-1',
      nodeSupportsRtc: true,
      sendWsSignal: (f) {
        signals.add(f);
        return true;
      },
    );

    expect(rtc.state, PaRtcState.negotiating);
    expect(signals.length, 1);
    expect(signals.first['signalType'], 'offer');

    // 未及时打开 DataChannel 时超时回退 WSS
    await Future<void>.delayed(const Duration(milliseconds: 80));
    expect(rtc.state, PaRtcState.fallbackRelay);
    expect(rtc.badgeLabel, '中继');
    expect(rtc.shouldUseDirect('list_sessions', 'win-1'), isFalse);
  });

  test('校验 connGen 丢弃过期与错代号信令、只读直连生效、审批严禁直连与 seq 去重', () async {
    final adapter = _FakeRtcAdapter(offerPayload: {'type': 'offer', 'sdp': 'v=0...'});
    final rtc = PaRtcChannel(
      adapter: adapter,
      handshakeTimeout: const Duration(seconds: 5),
    );
    addTearDown(rtc.dispose);

    await rtc.startNegotiation(
      nodeId: 'win-2',
      targetDeviceId: 'dev-win-2',
      nodeSupportsRtc: true,
      sendWsSignal: (_) => true,
    );
    final gen = rtc.activeConnGen;

    // 错代号与已过期 answer 必须丢弃
    await rtc.handleSignal({
      'connGen': 'stale-gen',
      'signalType': 'answer',
      'payload': {'type': 'answer', 'sdp': 'bad'},
    });
    expect(adapter.appliedAnswerConnGen, isNull);

    await rtc.handleSignal({
      'connGen': gen,
      'signalType': 'answer',
      'payload': {'type': 'answer', 'sdp': 'expired'},
      'expiresAt': DateTime.now().millisecondsSinceEpoch - 1000,
    });
    expect(adapter.appliedAnswerConnGen, isNull);

    // 合法 answer + 建连就绪
    await rtc.handleSignal({
      'connGen': gen,
      'signalType': 'answer',
      'payload': {'type': 'answer', 'sdp': 'ok'},
      'expiresAt': DateTime.now().millisecondsSinceEpoch + 10000,
    });
    expect(adapter.appliedAnswerConnGen, gen);
    rtc.markConnected(gen);
    expect(rtc.state, PaRtcState.connected);
    expect(rtc.badgeLabel, '直连');

    // 只读允许直连，审批与派单禁止走直连
    expect(rtc.shouldUseDirect('list_sessions', 'win-2'), isTrue);
    expect(rtc.shouldUseDirect('get_diff', 'win-2'), isTrue);
    expect(rtc.shouldUseDirect('resolve_approval', 'win-2'), isFalse);
    expect(rtc.shouldUseDirect('approve_action', 'win-2'), isFalse);
    expect(rtc.shouldUseDirect('dispatch_task', 'win-2'), isFalse);

    // 跨通道 seq 单调去重
    expect(rtc.acceptStreamSeq('s1', 'st_a', 1), isTrue);
    expect(rtc.acceptStreamSeq('s1', 'st_a', 1), isFalse);
    expect(rtc.acceptStreamSeq('s1', 'st_a', 2), isTrue);

    // 关闭开关后立即回落中继
    rtc.setEnabled(false);
    expect(rtc.badgeLabel, '中继');
    expect(rtc.shouldUseDirect('list_sessions', 'win-2'), isFalse);
  });

  test('默认 NoopPaRtcPeerAdapter 诚实标记 isSupported=false 且不可被虚报启用', () {
    final rtc = PaRtcChannel();
    addTearDown(rtc.dispose);
    expect(rtc.isSupported, isFalse);
    expect(rtc.enabled, isFalse);
    expect(rtc.badgeLabel, '中继');
    rtc.setEnabled(true);
    expect(rtc.enabled, isFalse);
  });
}
