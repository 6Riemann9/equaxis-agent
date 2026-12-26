part of 'pa_controller.dart';

/// 与 desktop/src/main/pa-fleet/pairing.ts 对齐的默认中继地址
const String kDefaultPaRelayUrl = 'https://equaxis-pa-relay.woshilibai678.workers.dev';

class PaThreadState {
  PaThreadState({required this.sessionId});
  final String sessionId;
  String sessionFile = '';
  String cwd = '';
  bool loadingHistory = false;
  bool loadedOnce = false;
  bool hasMore = false;
  int loadedStart = 0;
  bool isRunning = false;
  String modelLabel = '';
  String streamId = '';
  int lastSeq = 0;
  final List<PaChatMessage> messages = [];
}

class PaDraftTurn {
  PaDraftTurn({
    required this.cmdId,
    required this.nodeId,
    required this.cwd,
    required this.userMsg,
    required this.navGen,
    this.stage = 'sending',
    this.error = '',
  });

  final String cmdId;
  final String nodeId;
  final String cwd;
  final PaChatMessage userMsg;
  final int navGen;
  String stage;
  String error;
}

class _PendingCommand {
  _PendingCommand({
    required this.cmdId,
    required this.action,
    required this.nodeId,
    required this.authGen,
    this.sessionId = '',
    this.cwd = '',
    this.userMsg,
    this.navGen,
    this.older = false,
    this.filePath = '',
    this.dirPath = '',
    this.staged = false,
    this.reqGen,
    this.checkCmdId = '',
    this.approvalId = '',
    this.prevValue = '',
    this.timer,
  });

  final String cmdId;
  final String action;
  final String nodeId;
  final int authGen;
  final String sessionId;
  final String cwd;
  final PaChatMessage? userMsg;
  final int? navGen;
  final bool older;
  final String filePath;
  final String dirPath;
  final bool staged;
  final int? reqGen;
  final String checkCmdId;
  final String approvalId;
  final String prevValue;
  bool boundShown = false;
  Timer? timer;
}

String stageDisplayLabel(String stage) {
  switch (stage) {
    case 'received':
      return '电脑已接收';
    case 'preparing_runtime':
      return '正在准备运行时…';
    case 'running':
      return '正在执行…';
    case 'queued':
      return '已加入离线队列';
    case 'bound':
      return '已绑定会话';
    case 'unknown':
      return '状态不明';
    case 'failed':
      return '发送失败';
    default:
      return '正在发送…';
  }
}
