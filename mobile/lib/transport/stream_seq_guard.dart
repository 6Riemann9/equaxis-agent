/// 跨重连 WSS 流式事件去重器：
/// 按 (nodeId, sessionId) 追踪当前 (streamId, lastSeq)，
/// 防止断线重连或 resume_session 回放导致重复追加历史流式增量。
class StreamSeqDeduplicator {
  StreamSeqDeduplicator({this.maxEntries = 128})
      : assert(maxEntries > 0, 'maxEntries must be positive');

  final int maxEntries;
  final Map<String, ({String streamId, int lastSeq})> _cursors = {};

  static String _key(String sessionId, String nodeId) =>
      nodeId.isEmpty ? sessionId : '$nodeId:$sessionId';

  /// 返回 true 表示应接收并推进游标；返回 false 表示重复或倒退序号应丢弃。
  /// 当 streamId 变更（如桌面端重建会话流实例）时，自动重置游标至新 streamId 与 seq。
  bool acceptStreamSeq(
    String sessionId,
    String streamId,
    int? seq, {
    String nodeId = '',
  }) {
    if (sessionId.isEmpty || streamId.isEmpty || seq == null) return true;
    final key = _key(sessionId, nodeId);
    final prev = _cursors[key];
    if (prev != null && prev.streamId == streamId && seq <= prev.lastSeq) {
      return false;
    }
    _cursors.remove(key);
    _cursors[key] = (streamId: streamId, lastSeq: seq);
    while (_cursors.length > maxEntries) {
      _cursors.remove(_cursors.keys.first);
    }
    return true;
  }

  /// 查询指定会话当前已确认的最新流游标
  ({String streamId, int lastSeq})? cursorFor(String sessionId, {String nodeId = ''}) {
    if (sessionId.isEmpty) return null;
    return _cursors[_key(sessionId, nodeId)];
  }

  /// 清理单个会话的去重游标
  void resetSession(String sessionId, {String nodeId = ''}) {
    if (sessionId.isEmpty) return;
    _cursors.remove(_key(sessionId, nodeId));
  }

  /// 清理指定节点下全部会话的去重游标
  void clearNode(String nodeId) {
    if (nodeId.isEmpty) return;
    final prefix = '$nodeId:';
    _cursors.removeWhere((k, _) => k.startsWith(prefix));
  }

  /// 登出、撤销或切换账号时彻底清空全部游标
  void reset() {
    _cursors.clear();
  }

  int get trackedSessionCount => _cursors.length;
}
