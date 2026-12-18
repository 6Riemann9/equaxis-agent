part of 'pa_controller.dart';

/// 底层指令发送、WebSocket 状态回调与控制面协议帧解析
extension PaControllerTransport on PaController {
  String _nextCmdId() {
    _seqCounter += 1;
    return 'mc_${DateTime.now().millisecondsSinceEpoch.toRadixString(36)}_$_seqCounter';
  }

  String _sendCommand(
    String action,
    Map<String, dynamic> payload, {
    String sessionId = '',
    bool older = false,
    String filePath = '',
    String checkCmdId = '',
  }) {
    return _sendRawCommand(
      cmdId: _nextCmdId(),
      action: action,
      nodeId: _activeNodeId,
      payload: payload,
      sessionId: sessionId,
      cwd: currentCwd,
      navGen: _navGen,
      older: older,
      filePath: filePath,
      checkCmdId: checkCmdId,
    );
  }

  String _sendRawCommand({
    required String cmdId,
    required String action,
    required String nodeId,
    required Map<String, dynamic> payload,
    String sessionId = '',
    String cwd = '',
    PaChatMessage? userMsg,
    int? navGen,
    bool older = false,
    String filePath = '',
    String checkCmdId = '',
  }) {
    if (nodeId.isEmpty || transport.currentStatus.phase != PaConnectionPhase.open) {
      return '';
    }
    _pendingCmds[cmdId]?.timer?.cancel();
    Timer? tmr;
    if (action == 'dispatch_task' || action == 'send_prompt') {
      tmr = Timer(commandTimeout, () {
        final p = _pendingCmds.remove(cmdId);
        if (p != null && p.authGen == _authGen) {
          _onDispatchError(nodeId, cmdId, p.sessionId, '等待回执超时，可核对或重试');
        }
      });
    }
    _pendingCmds[cmdId] = _PendingCommand(
      cmdId: cmdId,
      action: action,
      nodeId: nodeId,
      authGen: _authGen,
      sessionId: sessionId,
      cwd: cwd,
      userMsg: userMsg,
      navGen: navGen,
      older: older,
      filePath: filePath,
      checkCmdId: checkCmdId,
      timer: tmr,
    );
    final frame = {
      'type': 'client_cmd',
      'cmdId': cmdId,
      'nodeId': nodeId,
      'action': action,
      'payload': payload,
    };
    final sentViaRtc =
        _rtcChannel.shouldUseDirect(action, nodeId) && _rtcChannel.sendDirectCommand(frame);
    final ok = sentViaRtc || transport.sendFrame(frame);
    if (!ok) {
      _pendingCmds.remove(cmdId)?.timer?.cancel();
      return '';
    }
    return cmdId;
  }

  void _handleTransportStatus(PaTransportStatus st) {
    if (st.revoked) {
      unawaited(
        _resetAccountState(
          clearPersistedAccount: true,
          archiveUnsent: true,
          authError: st.error ?? '设备授权已失效，请重新配对',
        ),
      );
      unawaited(transport.disconnect());
    } else if (st.phase == PaConnectionPhase.open) {
      _syncedNodes.clear();
      _cancelAllStatusPolls(resetAttempts: true);
      _pendingCmds.removeWhere((_, p) {
        if (p.action == 'dispatch_status') {
          p.timer?.cancel();
          return true;
        }
        return false;
      });
      if (_activeNodeId.isNotEmpty) {
        final node = currentNode;
        if (node?.online == true) {
          _syncNode(_activeNodeId, forceResume: true);
        }
      }
      _reconcileOutbox();
    }
    _safeNotify();
  }

  void _syncNode(String nodeId, {bool forceResume = false}) {
    if (nodeId.isEmpty || transport.currentStatus.phase != PaConnectionPhase.open) return;
    _syncedNodes.add(nodeId);
    final cwd = nodeId == _activeNodeId ? currentCwd : (_projByNode[nodeId] ?? '');
    _sendRawCommand(
      cmdId: _nextCmdId(),
      action: 'list_sessions',
      nodeId: nodeId,
      cwd: cwd,
      navGen: _navGen,
      payload: {if (cwd.isNotEmpty) 'cwd': cwd, 'limit': 30},
    );
    _sendRawCommand(
      cmdId: _nextCmdId(),
      action: 'get_models',
      nodeId: nodeId,
      cwd: cwd,
      navGen: _navGen,
      payload: {if (cwd.isNotEmpty) 'cwd': cwd},
    );
    if (forceResume && nodeId == _activeNodeId && activeSessionId.isNotEmpty) {
      final th = activeThread;
      if (th != null && th.streamId.isNotEmpty && th.lastSeq > 0) {
        _sendRawCommand(
          cmdId: _nextCmdId(),
          action: 'resume_session',
          nodeId: nodeId,
          sessionId: th.sessionId,
          cwd: th.cwd,
          navGen: _navGen,
          payload: {'sessionId': th.sessionId, 'streamId': th.streamId, 'lastSeq': th.lastSeq},
        );
      }
    }
  }

  void _handleFrame(Map<String, dynamic> frame) {
    if (_disposed || !isAuthenticated) return;
    final type = frame['type']?.toString() ?? '';
    if (type == 'fleet_state') {
      final prevOnline = _fleet.nodes.where((n) => n.online).map((n) => n.nodeId).toSet();
      _isSyncing = false;
      _fleet = PaFleetState.fromJson(frame);
      _pickActiveNode();
      _detectRecoverableArchiveForFleet();
      for (final n in _fleet.nodes) {
        final live = _liveApprovals[n.nodeId];
        if (live != null) {
          final snapIds = n.pendingApprovals.map((a) => a.id).toSet();
          live.removeWhere((id, _) => snapIds.contains(id));
        }
        for (final snap in n.sessions) {
          final th = _threads['${n.nodeId}:${snap.sessionId}'];
          if (th != null) {
            th.isRunning = snap.isRunning;
            if (!th.isRunning) {
              for (final m in th.messages) {
                m.streaming = false;
                for (final t in m.tools) {
                  if (t.status == 'running') t.status = 'done';
                }
              }
            }
          }
        }
      }
      final node = currentNode;
      if (node != null && node.online && !_syncedNodes.contains(node.nodeId)) {
        _syncNode(node.nodeId, forceResume: true);
      }
      final newlyOnline =
          _fleet.nodes.where((n) => n.online && !prevOnline.contains(n.nodeId)).map((n) => n.nodeId).toSet();
      if (newlyOnline.isNotEmpty) {
        _reconcileOutbox(nodeIds: newlyOnline);
      }
      _safeNotify();
      return;
    }

    if (type == 'dispatch_ack') {
      _onDispatchAck(frame);
      return;
    }

    if (type == 'turn_bound') {
      _onTurnBound(frame);
      return;
    }

    if (type == 'pair_pending' && frame['request'] is Map) {
      final req = PaPendingPairRequest.fromJson(
        (frame['request'] as Map).map((k, v) => MapEntry(k.toString(), v)),
      );
      _pendingPairs = [req, ..._pendingPairs.where((p) => p.pairId != req.pairId)];
      _showNotice('收到新设备配对请求 · 核对码 ${req.verifyCode}');
      _safeNotify();
      return;
    }

    if (type == 'node_events') {
      final nodeId = frame['nodeId']?.toString() ?? '';
      final events = frame['events'] is List ? frame['events'] as List : const [];
      for (final item in events) {
        if (item is Map) {
          onNodeEvent(nodeId, PaStreamEvent.fromJson(item.map((k, v) => MapEntry(k.toString(), v))));
        }
      }
      _safeNotify();
      return;
    }

    if (type == 'cmd_result') {
      _onCmdResult(frame);
      return;
    }

    if (type == 'rtc_signal') {
      unawaited(_rtcChannel.handleSignal(frame));
      return;
    }

    if (type == 'rtc_signal_error') {
      _rtcChannel.handleSignalError(frame);
    }
  }

  void _pickActiveNode() {
    if (_fleet.nodes.isEmpty) return;
    PaNodeInfo? current;
    for (final n in _fleet.nodes) {
      if (n.nodeId == _activeNodeId) {
        current = n;
        break;
      }
    }
    if (current == null) {
      final firstOn = _fleet.nodes.where((n) => n.online).toList();
      final chosen = firstOn.isNotEmpty ? firstOn.first : _fleet.nodes.first;
      if (_activeNodeId != chosen.nodeId) {
        _activeNodeId = chosen.nodeId;
        _navGen += 1;
        unawaited(store.saveLastNodeId(_activeNodeId));
      }
      return;
    }
    if (!current.online && current.nodeId != _manualOfflineNodeId) {
      final onlineNodes = _fleet.nodes.where((n) => n.online).toList();
      if (onlineNodes.isNotEmpty) {
        onlineNodes.sort((a, b) => b.runningCount.compareTo(a.runningCount));
        final best = onlineNodes.first;
        _activeNodeId = best.nodeId;
        _navGen += 1;
        unawaited(store.saveLastNodeId(_activeNodeId));
        _showNotice('上次节点已离线，已自动切至在线节点 ${best.name}');
      }
    }
  }

  static const _stageRank = <String, int>{
    'sending': 0,
    'queued': 1,
    'received': 2,
    'preparing_runtime': 3,
    'running': 4,
    'bound': 5,
  };

  bool _shouldAdvanceStage(String prev, String next) {
    final nextR = _stageRank[next];
    final prevR = _stageRank[prev];
    if (nextR == null || prevR == null) return true;
    return nextR >= prevR;
  }

  void _onDispatchAck(Map<String, dynamic> frame) {
    final cmdId = frame['cmdId']?.toString() ?? '';
    final stage = frame['stage']?.toString() ?? 'received';
    final ackNodeId = frame['nodeId']?.toString() ?? '';
    if (cmdId.isEmpty) return;
    _pendingCmds[cmdId]?.timer?.cancel();
    final ob = findOutbox(cmdId);
    if (ob != null && ackNodeId.isNotEmpty && ob.nodeId.isNotEmpty && ob.nodeId != ackNodeId) {
      return;
    }
    if (ob != null && _shouldAdvanceStage(ob.stage, stage)) {
      ob.stage = stage;
      ob.error = '';
      unawaited(_persistOutbox());
    }
    for (final dt in _draftTurns) {
      if (dt.cmdId == cmdId && dt.stage != 'bound' && _shouldAdvanceStage(dt.stage, stage)) {
        dt.stage = stage;
        dt.error = '';
      }
    }
    _safeNotify();
  }

  void _onTurnBound(Map<String, dynamic> frame) {
    final cmdId = frame['cmdId']?.toString() ?? '';
    final sid = frame['sessionId']?.toString() ?? '';
    final nodeId = frame['nodeId']?.toString() ?? _activeNodeId;
    final turnId = frame['turnId']?.toString() ?? '';
    if (sid.isEmpty || nodeId.isEmpty) return;

    _pendingCmds[cmdId]?.timer?.cancel();
    _bindOutboxToSession(
      cmdId: cmdId,
      nodeId: nodeId,
      sessionId: sid,
      turnId: turnId,
      sessionFile: frame['sessionFile']?.toString() ?? '',
      cwd: frame['cwd']?.toString() ?? '',
      stage: 'bound',
    );
    if (cmdId.isNotEmpty && _pendingCmds.containsKey(cmdId)) {
      _pendingCmds[cmdId]!.boundShown = true;
    }
    _safeNotify();
  }

  void _onDispatchError(String nodeId, String cmdId, String prevSid, String error) {
    _cancelStatusPoll(cmdId);
    _statusPollAttempts.remove(cmdId);
    _manualStatusChecks.remove(cmdId);
    final ob = findOutbox(cmdId);
    if (ob != null) {
      ob.stage = 'failed';
      ob.error = error;
      unawaited(_persistOutbox());
    }
    PaDraftTurn? draft;
    for (final dt in _draftTurns) {
      if (dt.cmdId == cmdId) {
        draft = dt;
        dt.stage = 'failed';
        dt.error = error;
      }
    }
    if (draft == null && prevSid.isNotEmpty) {
      final th = _ensureThread(nodeId, prevSid);
      if (!th.messages.any((m) => m.retryCmdId == cmdId)) {
        th.messages.add(
          PaChatMessage(
            id: 'err_$cmdId',
            role: 'system',
            text: '[派单失败] $error',
            isError: true,
            retryCmdId: cmdId,
            timestamp: DateTime.now().millisecondsSinceEpoch,
          ),
        );
      }
    }
    _showNotice('派单失败: $error', isError: true);
    _safeNotify();
  }
}
