part of 'pa_controller.dart';

/// 底层指令发送、加密 WSS 状态回调、流序号去重与控制面协议帧解析
extension PaControllerTransport on PaController {
  static const Set<String> _readOnlyQueryActions = {
    'get_diff',
    'get_diff_file',
    'list_files',
    'read_file',
    'get_session_history',
    'list_sessions',
    'get_models',
    'get_status',
  };

  static final RegExp _cmdAuthGenRe = RegExp(r'^mc_g(\d+)_');

  String _nextCmdId() {
    _seqCounter += 1;
    return 'mc_g${_authGen}_${DateTime.now().millisecondsSinceEpoch.toRadixString(36)}_$_seqCounter';
  }

  bool _isStaleAuthCmdId(String cmdId) {
    if (cmdId.isEmpty) return false;
    if (_staleAuthCmdIds.contains(cmdId)) return true;
    final m = _cmdAuthGenRe.firstMatch(cmdId);
    if (m != null) {
      final parsedGen = int.tryParse(m.group(1) ?? '');
      if (parsedGen != null && parsedGen != _authGen) return true;
    }
    return false;
  }

  String _sendCommand(
    String action,
    Map<String, dynamic> payload, {
    String sessionId = '',
    bool older = false,
    String filePath = '',
    String dirPath = '',
    bool staged = false,
    int? reqGen,
    String checkCmdId = '',
    String prevValue = '',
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
      dirPath: dirPath,
      staged: staged,
      reqGen: reqGen,
      checkCmdId: checkCmdId,
      prevValue: prevValue,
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
    String dirPath = '',
    bool staged = false,
    int? reqGen,
    String checkCmdId = '',
    String prevValue = '',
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
    } else if (action == 'get_diff' ||
        action == 'get_diff_file' ||
        action == 'list_files' ||
        action == 'read_file') {
      tmr = Timer(commandTimeout, () {
        final p = _pendingCmds.remove(cmdId);
        if (p == null || p.authGen != _authGen || p.nodeId != _activeNodeId) return;
        _onReadOnlyQueryTimeout(p);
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
      dirPath: dirPath,
      staged: staged,
      reqGen: reqGen,
      checkCmdId: checkCmdId,
      prevValue: prevValue,
      timer: tmr,
    );
    final frame = {
      'type': 'client_cmd',
      'cmdId': cmdId,
      'nodeId': nodeId,
      'action': action,
      'payload': payload,
    };
    final ok = transport.sendFrame(frame);
    if (!ok) {
      _pendingCmds.remove(cmdId)?.timer?.cancel();
      return '';
    }
    return cmdId;
  }

  void _onReadOnlyQueryTimeout(_PendingCommand p) {
    if (p.navGen != null && p.navGen != _navGen) return;
    if (p.action == 'get_diff' && p.reqGen == _diffReqGen) {
      _diffLoading = false;
      _diffOverview = PaDiffOverview(
        ok: false,
        cwd: currentCwd,
        branch: _diffOverview.branch,
        files: _diffOverview.files,
        error: '获取变更超时，请点击刷新重试',
      );
      _safeNotify();
      return;
    }
    if (p.action == 'get_diff_file' && p.reqGen == _diffReqGen && p.filePath.isNotEmpty) {
      final key = PaController.diffPatchCacheKey(p.filePath, staged: p.staged);
      _diffPatches[key] = (
        loading: false,
        patch: '',
        truncated: false,
        error: '读取补丁超时，请重试',
      );
      _safeNotify();
      return;
    }
    if (p.action == 'list_files' && p.reqGen == _filesReqGen) {
      _filesLoading = false;
      _filesOverview = PaRemoteFilesOverview(
        ok: false,
        root: _filesOverview.root,
        dirPath: p.dirPath,
        nodes: const [],
        error: '获取目录列表超时，请点击刷新重试',
      );
      _safeNotify();
      return;
    }
    if (p.action == 'read_file' && p.reqGen == _fileReadReqGen) {
      _fileContent = PaRemoteFileReadState.errorState(
        relPath: p.filePath,
        error: '读取文件超时，请重试',
      );
      _safeNotify();
    }
  }

  void _cancelPendingReadOnlyQueries() {
    _pendingCmds.removeWhere((_, p) {
      if (_readOnlyQueryActions.contains(p.action)) {
        p.timer?.cancel();
        return true;
      }
      return false;
    });
  }

  void _clearPendingRemoteQueriesOnDisconnect({bool clearAllLiveApprovals = true}) {
    _cancelPendingReadOnlyQueries();
    _pendingCmds.removeWhere((_, p) {
      if (p.action == 'resolve_approval' &&
          (clearAllLiveApprovals || p.nodeId == _activeNodeId)) {
        p.timer?.cancel();
        return true;
      }
      return false;
    });
    if (clearAllLiveApprovals) {
      _busyApprovalIds.clear();
      _liveApprovals.clear();
    } else if (_activeNodeId.isNotEmpty) {
      _liveApprovals.remove(_activeNodeId);
      final prefix = '$_activeNodeId:';
      _busyApprovalIds.removeWhere((k) => k.startsWith(prefix));
    }
    _isSyncing = false;

    if (_diffLoading) {
      _diffReqGen += 1;
      _diffLoading = false;
      final sameDiffCwd =
          normalizeWorkspacePathKey(_diffOverview.cwd) == normalizeWorkspacePathKey(currentCwd);
      final keepFiles = sameDiffCwd ? _diffOverview.files : const <PaDiffFileEntry>[];
      _diffOverview = PaDiffOverview(
        ok: false,
        cwd: currentCwd,
        branch: sameDiffCwd ? _diffOverview.branch : '',
        files: keepFiles,
        error: '连接已断开，请重连后刷新',
      );
    }

    var hadLoadingPatch = false;
    final loadingPatchKeys = _diffPatches.entries
        .where((e) => e.value.loading)
        .map((e) => e.key)
        .toList();
    for (final k in loadingPatchKeys) {
      hadLoadingPatch = true;
      _diffPatches[k] = (
        loading: false,
        patch: '',
        truncated: false,
        error: '连接已断开，请重连后重试',
      );
    }
    if (hadLoadingPatch) {
      _diffReqGen += 1;
    }

    if (_filesLoading) {
      _filesReqGen += 1;
      _filesLoading = false;
      if (_filesOverview.nodes.isEmpty || _filesOverview.dirPath != _currentFilesDirPath) {
        _filesOverview = PaRemoteFilesOverview(
          ok: false,
          root: _filesOverview.root,
          dirPath: _currentFilesDirPath,
          nodes: const [],
          error: '连接已断开，请重连后刷新',
        );
      }
    }

    if (_fileContent.loading) {
      _fileReadReqGen += 1;
      _fileContent = PaRemoteFileReadState.errorState(
        relPath: _fileContent.relPath,
        error: '连接已断开，请重连后重试',
      );
    }

    for (final th in _threads.values) {
      th.loadingHistory = false;
    }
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
    } else if (st.phase == PaConnectionPhase.connecting) {
      _isSyncing = true;
    } else if (st.phase == PaConnectionPhase.closed || st.phase == PaConnectionPhase.idle) {
      _clearPendingRemoteQueriesOnDisconnect();
    } else if (st.phase == PaConnectionPhase.open) {
      _syncedNodes.clear();
      _liveApprovals.clear();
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
      action: 'get_status',
      nodeId: nodeId,
      cwd: cwd,
      navGen: _navGen,
      payload: const {},
    );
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
      final th = _ensureThread(nodeId, activeSessionId);
      if (th.streamId.isNotEmpty && th.lastSeq > 0) {
        _sendRawCommand(
          cmdId: _nextCmdId(),
          action: 'resume_session',
          nodeId: nodeId,
          sessionId: th.sessionId,
          cwd: th.cwd,
          navGen: _navGen,
          payload: {'sessionId': th.sessionId, 'streamId': th.streamId, 'lastSeq': th.lastSeq},
        );
      } else if (!th.loadingHistory) {
        th.loadingHistory = true;
        _sendRawCommand(
          cmdId: _nextCmdId(),
          action: 'get_session_history',
          nodeId: nodeId,
          sessionId: th.sessionId,
          cwd: th.cwd.isNotEmpty ? th.cwd : cwd,
          navGen: _navGen,
          payload: {
            'sessionId': th.sessionId,
            if (th.sessionFile.isNotEmpty) 'sessionFile': th.sessionFile,
            'limit': 40,
          },
        );
      }
    }
  }

  /// 统一流式事件入口：经 StreamSeqDeduplicator 跨重连去重后再应用至会话线程
  void _ingestNodeEvent(String nodeId, PaStreamEvent ev) {
    if (ev.sessionId.isEmpty && ev.turnId.isNotEmpty) {
      final key = '$nodeId:${ev.turnId}';
      final list = _preBindBuffer.putIfAbsent(key, () => []);
      if (list.length < 200) list.add(ev);
      while (_preBindBuffer.length > 64) {
        _preBindBuffer.remove(_preBindBuffer.keys.first);
      }
      return;
    }
    final sid = ev.sessionId.isNotEmpty ? ev.sessionId : '__node__';
    if (ev.streamId.isNotEmpty && ev.seq != null) {
      if (!_streamSeqGuard.acceptStreamSeq(sid, ev.streamId, ev.seq, nodeId: nodeId)) {
        return;
      }
      final th = _ensureThread(nodeId, sid);
      th.streamId = ev.streamId;
      th.lastSeq = ev.seq!;
    }
    _applyNodeEvent(nodeId, sid, ev);
  }

  void _handleFrame(Map<String, dynamic> frame) {
    if (_disposed || !isAuthenticated) return;
    final type = frame['type']?.toString() ?? '';
    if (type.startsWith('personal_sync_')) {
      if (!_personalSyncFramesCtrl.isClosed) {
        _personalSyncFramesCtrl.add(frame);
      }
      return;
    }
    if (type == 'fleet_state') {
      final prevOnline = _fleet.nodes.where((n) => n.online).map((n) => n.nodeId).toSet();
      _isSyncing = false;
      _fleet = PaFleetState.fromJson(frame);
      _pickActiveNode();
      _detectRecoverableArchiveForFleet();
      final fleetNodeIdSet = _fleet.nodes.map((n) => n.nodeId).toSet();
      _liveApprovals.removeWhere((nodeId, _) => !fleetNodeIdSet.contains(nodeId));
      for (final n in _fleet.nodes) {
        if (!n.online) {
          _liveApprovals.remove(n.nodeId);
          if (n.nodeId == _activeNodeId && prevOnline.contains(n.nodeId)) {
            _clearPendingRemoteQueriesOnDisconnect(clearAllLiveApprovals: false);
          }
        } else {
          final live = _liveApprovals[n.nodeId];
          if (live != null) {
            final snapIds = n.pendingApprovals.map((a) => a.id).toSet();
            live.removeWhere((id, _) => snapIds.contains(id));
          }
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
          _ingestNodeEvent(
            nodeId,
            PaStreamEvent.fromJson(item.map((k, v) => MapEntry(k.toString(), v))),
          );
        }
      }
      _safeNotify();
      return;
    }

    if (type == 'cmd_result') {
      _onCmdResult(frame);
      return;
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
        _cancelPendingReadOnlyQueries();
        _clearDiffState(cwd: currentCwd);
        clearFileBrowserCache(notify: false);
        _permissionMode = 'default';
        _selectedModelKey = '';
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
        _cancelPendingReadOnlyQueries();
        _clearDiffState(cwd: currentCwd);
        clearFileBrowserCache(notify: false);
        _permissionMode = 'default';
        _selectedModelKey = '';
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
    if (cmdId.isEmpty || _isStaleAuthCmdId(cmdId)) return;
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
    if (cmdId.isNotEmpty && _isStaleAuthCmdId(cmdId)) return;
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
        _persistTailCache();
      }
    }
    _showNotice('派单失败: $error', isError: true);
    _safeNotify();
  }
}
