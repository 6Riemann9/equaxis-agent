part of 'pa_controller.dart';

/// 指令派发、队列状态轮询对账、审批处理、Diff 查看与多设备管理
extension PaControllerDispatch on PaController {
  Future<bool> dispatchPrompt(String rawPrompt) async {
    final text = rawPrompt.trim();
    if (text.isEmpty || _activeNodeId.isEmpty) return false;

    final myAuthGen = _authGen;
    final myNavGen = _navGen;
    final originDraftKey = _draftContextKey();
    final draftBefore = _drafts[originDraftKey];
    final submittedTrimmed = text;

    if (_outbox.length >= PaLocalStore.maxOutboxItems) {
      await _preserveDraftIfUnchanged(
        originDraftKey,
        text,
        snapshotBefore: draftBefore,
        expectedAuthGen: myAuthGen,
      );
      _showNotice(
        '待发队列已达上限（${PaLocalStore.maxOutboxItems} 条），已保留输入内容；请等待任务完成、或点击重试/删除待办后再发送',
        isError: true,
      );
      return false;
    }

    final nodeId = _activeNodeId;
    final cwd = currentCwd;
    final prevSid = activeSessionId;
    final thExisting = prevSid.isNotEmpty ? _threads['$nodeId:$prevSid'] : null;
    final sFile = thExisting?.sessionFile ?? '';
    final streamingBehavior = isActiveSessionRunning ? 'steer' : '';
    final cmdId = _nextCmdId();
    final now = DateTime.now().millisecondsSinceEpoch;
    final uMsg = PaChatMessage(
      id: 'u_$cmdId',
      role: 'user',
      text: text,
      timestamp: now,
      cmdId: cmdId,
    );

    final outboxItem = PaOutboxItem(
      cmdId: cmdId,
      nodeId: nodeId,
      cwd: cwd,
      sessionId: prevSid,
      sessionFile: sFile,
      prompt: text,
      permissionMode: _permissionMode,
      modelKey: _selectedModelKey,
      streamingBehavior: streamingBehavior,
      userMsgId: uMsg.id,
      stage: 'sending',
      createdAt: now,
    );

    _outbox.add(outboxItem);
    var persisted = false;
    var threw = false;
    try {
      persisted = await store.saveOutbox(_outbox);
    } catch (_) {
      persisted = false;
      threw = true;
    }
    if (_disposed || _authGen != myAuthGen) {
      _outbox.removeWhere((x) => x.cmdId == cmdId);
      return false;
    }
    if (!persisted) {
      _outbox.removeWhere((x) => x.cmdId == cmdId);
      await _preserveDraftIfUnchanged(
        originDraftKey,
        text,
        snapshotBefore: draftBefore,
        expectedAuthGen: myAuthGen,
      );
      _showNotice(
        threw
            ? '待发队列写入异常，已保留输入内容；请检查存储空间或清理待办后重试'
            : '待发记录保存失败，已保留编辑框文字；请重试或清理待发队列',
        isError: true,
      );
      return false;
    }

    if (_drafts[originDraftKey]?.trim() == submittedTrimmed) {
      _drafts.remove(originDraftKey);
      await _persistDrafts();
      if (_disposed || _authGen != myAuthGen) return false;
    }

    if (prevSid.isNotEmpty) {
      _ensureThread(nodeId, prevSid).messages.add(uMsg);
      _persistTailCache();
    } else {
      _draftTurns.add(
        PaDraftTurn(
          cmdId: cmdId,
          nodeId: nodeId,
          cwd: cwd,
          userMsg: uMsg,
          navGen: myNavGen,
        ),
      );
    }
    _safeNotify();

    final sent = _sendRawCommand(
      cmdId: cmdId,
      action: 'dispatch_task',
      nodeId: nodeId,
      payload: outboxItem.toPayload(),
      sessionId: prevSid,
      cwd: cwd,
      userMsg: uMsg,
      navGen: myNavGen,
    );
    if (sent.isEmpty) {
      _onDispatchError(nodeId, cmdId, prevSid, 'WebSocket 未连接，请稍后重试');
    }
    return true;
  }

  void retryOutboxCommand(String cmdId) {
    final ob = findOutbox(cmdId);
    if (ob == null) return;
    _pendingCmds.remove(cmdId)?.timer?.cancel();
    _cancelStatusPoll(cmdId);
    _statusPollAttempts.remove(cmdId);
    _manualStatusChecks.remove(cmdId);
    ob.stage = 'sending';
    ob.error = '';
    unawaited(_persistOutbox());

    PaDraftTurn? matchedDraft;
    for (final dt in _draftTurns) {
      if (dt.cmdId == cmdId) {
        matchedDraft = dt;
        dt.stage = 'sending';
        dt.error = '';
      }
    }
    if (ob.sessionId.isNotEmpty) {
      _ensureThread(ob.nodeId, ob.sessionId)
          .messages
          .removeWhere((m) => m.retryCmdId == cmdId);
    }
    _safeNotify();

    final uMsg = matchedDraft?.userMsg ??
        PaChatMessage(
          id: ob.userMsgId,
          role: 'user',
          text: ob.prompt,
          timestamp: ob.createdAt,
          cmdId: ob.cmdId,
        );
    final sent = _sendRawCommand(
      cmdId: cmdId,
      action: 'dispatch_task',
      nodeId: ob.nodeId,
      payload: ob.toPayload(),
      sessionId: ob.sessionId,
      cwd: ob.cwd,
      userMsg: uMsg,
      navGen: _navGen,
    );
    if (sent.isEmpty) {
      _onDispatchError(ob.nodeId, cmdId, ob.sessionId, 'WebSocket 未连接，请稍后重试');
    }
  }

  void checkDispatchStatus(String cmdId) {
    final ob = findOutbox(cmdId);
    final targetNodeId = (ob != null && ob.nodeId.isNotEmpty) ? ob.nodeId : _activeNodeId;
    if (targetNodeId.isEmpty) return;
    _cancelStatusPoll(cmdId);
    _statusPollAttempts.remove(cmdId);
    _manualStatusChecks.add(cmdId);
    _sendRawCommand(
      cmdId: _nextCmdId(),
      action: 'dispatch_status',
      nodeId: targetNodeId,
      payload: {'cmdId': cmdId},
      sessionId: ob?.sessionId ?? '',
      cwd: ob?.cwd ?? currentCwd,
      navGen: _navGen,
      checkCmdId: cmdId,
    );
  }

  void _cancelStatusPoll(String cmdId) {
    _statusPollTimers.remove(cmdId)?.cancel();
  }

  void _cancelAllStatusPolls({bool resetAttempts = false}) {
    for (final t in _statusPollTimers.values) {
      t.cancel();
    }
    _statusPollTimers.clear();
    if (resetAttempts) {
      _statusPollAttempts.clear();
    }
  }

  bool _isNodeOnlineForReconcile(String nodeId) {
    if (nodeId.isEmpty) return false;
    for (final n in _fleet.nodes) {
      if (n.nodeId == nodeId) return n.online;
    }
    return false;
  }

  bool _hasInFlightStatusCheck(String cmdId) {
    if (_statusPollTimers.containsKey(cmdId)) return true;
    for (final p in _pendingCmds.values) {
      if (p.action == 'dispatch_status' && p.checkCmdId == cmdId) return true;
    }
    return false;
  }

  void _reconcileOutbox({Set<String>? nodeIds}) {
    if (_disposed || !isAuthenticated || transport.currentStatus.phase != PaConnectionPhase.open) {
      return;
    }
    for (final ob in List<PaOutboxItem>.from(_outbox)) {
      if (nodeIds != null && !nodeIds.contains(ob.nodeId)) continue;
      if (!PaController._reconcilableStages.contains(ob.stage)) continue;
      if (!_isNodeOnlineForReconcile(ob.nodeId)) continue;
      if (_hasInFlightStatusCheck(ob.cmdId)) continue;
      _sendRawCommand(
        cmdId: _nextCmdId(),
        action: 'dispatch_status',
        nodeId: ob.nodeId,
        payload: {'cmdId': ob.cmdId},
        sessionId: ob.sessionId,
        cwd: ob.cwd,
        navGen: _navGen,
        checkCmdId: ob.cmdId,
      );
    }
  }

  void _scheduleStatusPoll(String checkId, String targetNodeId) {
    _cancelStatusPoll(checkId);
    if (_disposed || !isAuthenticated || statusPollDelays.isEmpty) return;
    final ob = findOutbox(checkId);
    if (ob == null || !PaController._reconcilableStages.contains(ob.stage)) return;
    final attempt = _statusPollAttempts[checkId] ?? 0;
    if (attempt >= statusPollDelays.length) return;
    final myAuthGen = _authGen;
    _statusPollTimers[checkId] = Timer(statusPollDelays[attempt], () {
      _statusPollTimers.remove(checkId);
      if (_disposed || _authGen != myAuthGen || !isAuthenticated) return;
      if (transport.currentStatus.phase != PaConnectionPhase.open) return;
      final currentOb = findOutbox(checkId);
      if (currentOb == null || !PaController._reconcilableStages.contains(currentOb.stage)) return;
      final nodeId = currentOb.nodeId.isNotEmpty ? currentOb.nodeId : targetNodeId;
      if (!_isNodeOnlineForReconcile(nodeId)) return;
      _statusPollAttempts[checkId] = attempt + 1;
      _sendRawCommand(
        cmdId: _nextCmdId(),
        action: 'dispatch_status',
        nodeId: nodeId,
        payload: {'cmdId': checkId},
        sessionId: currentOb.sessionId,
        cwd: currentOb.cwd,
        navGen: _navGen,
        checkCmdId: checkId,
      );
    });
  }

  ({PaThreadState thread, PaDraftTurn? draft, PaOutboxItem? outbox}) _bindOutboxToSession({
    required String cmdId,
    required String nodeId,
    required String sessionId,
    String turnId = '',
    String sessionFile = '',
    String cwd = '',
    String stage = 'bound',
    bool removeFromOutbox = false,
  }) {
    final ob = findOutbox(cmdId);
    if (ob != null) {
      if (removeFromOutbox) {
        _outbox.removeWhere((x) => x.cmdId == cmdId);
      } else {
        ob.sessionId = sessionId;
        if (turnId.isNotEmpty) ob.turnId = turnId;
        ob.stage = stage;
        ob.error = '';
      }
      unawaited(_persistOutbox());
    }

    PaDraftTurn? dt;
    final dtIdx = _draftTurns.indexWhere((t) => t.cmdId == cmdId);
    if (dtIdx >= 0) {
      dt = _draftTurns.removeAt(dtIdx);
    }

    final th = _ensureThread(nodeId, sessionId);
    th.messages.removeWhere((m) => m.retryCmdId == cmdId);
    if (sessionFile.isNotEmpty) th.sessionFile = sessionFile;
    if (cwd.isNotEmpty) th.cwd = cwd;

    final uMsg = dt?.userMsg ??
        _pendingCmds[cmdId]?.userMsg ??
        (ob != null
            ? PaChatMessage(
                id: ob.userMsgId,
                role: 'user',
                text: ob.prompt,
                timestamp: ob.createdAt,
                cmdId: ob.cmdId,
              )
            : null);
    if (uMsg != null && !th.messages.any((m) => m.id == uMsg.id)) {
      final insertIdx =
          th.messages.indexWhere((m) => m.role == 'assistant' && m.timestamp >= uMsg.timestamp - 2000);
      if (insertIdx >= 0) {
        th.messages.insert(insertIdx, uMsg);
      } else {
        th.messages.add(uMsg);
      }
      _persistTailCache();
    }

    if (turnId.isNotEmpty) {
      final buffered = _preBindBuffer.remove('$nodeId:$turnId');
      if (buffered != null) {
        for (final ev in buffered) {
          onNodeEvent(
            nodeId,
            PaStreamEvent.fromJson({...ev.raw, 'sessionId': sessionId}),
          );
        }
      }
    }

    final activeCwdKey = normalizeWorkspacePathKey(currentCwd);
    final stayOnDraft = dt != null
        ? (dt.navGen == _navGen && normalizeWorkspacePathKey(dt.cwd) == activeCwdKey)
        : (activeSessionId.isEmpty &&
            ob != null &&
            ob.nodeId == nodeId &&
            normalizeWorkspacePathKey(ob.cwd) == activeCwdKey);
    if (stayOnDraft && nodeId == _activeNodeId) {
      _sessionByNode[nodeId] = sessionId;
      unawaited(store.saveSessionByNode(_sessionByNode));
    }

    return (thread: th, draft: dt, outbox: ob);
  }

  void resolveApproval({
    required String nodeId,
    required String sessionId,
    required String approvalId,
    required String decision,
    String? responseValue,
  }) {
    final cleanNodeId = nodeId.trim();
    final cleanApprovalId = approvalId.trim();
    if (cleanNodeId.isEmpty || cleanApprovalId.isEmpty) return;
    if (transport.currentStatus.phase != PaConnectionPhase.open) {
      _showNotice('连接未就绪，审批操作未发送', isError: true);
      return;
    }

    final cmdId = _nextCmdId();
    final myAuthGen = _authGen;
    final busyKey = PaController._approvalKey(cleanNodeId, cleanApprovalId);
    _busyApprovalIds.add(busyKey);
    _safeNotify();

    final tmr = Timer(commandTimeout, () {
      final p = _pendingCmds.remove(cmdId);
      if (p == null || p.authGen != _authGen) return;
      final stillPending = _pendingCmds.values.any(
        (other) =>
            other.action == 'resolve_approval' &&
            other.nodeId == cleanNodeId &&
            other.approvalId == cleanApprovalId,
      );
      if (!stillPending) {
        _busyApprovalIds.remove(busyKey);
      }
      _showNotice('审批响应超时，请重试', isError: true);
      _safeNotify();
    });

    _pendingCmds[cmdId] = _PendingCommand(
      cmdId: cmdId,
      action: 'resolve_approval',
      nodeId: cleanNodeId,
      authGen: myAuthGen,
      sessionId: sessionId,
      approvalId: cleanApprovalId,
      timer: tmr,
    );

    final sent = transport.sendFrame({
      'type': 'approve_action',
      'cmdId': cmdId,
      'nodeId': cleanNodeId,
      'sessionId': sessionId,
      'approvalId': cleanApprovalId,
      'decision': decision,
      'responseValue': ?responseValue,
    });
    if (!sent) {
      _pendingCmds.remove(cmdId)?.timer?.cancel();
      final stillPending = _pendingCmds.values.any(
        (other) =>
            other.action == 'resolve_approval' &&
            other.nodeId == cleanNodeId &&
            other.approvalId == cleanApprovalId,
      );
      if (!stillPending) {
        _busyApprovalIds.remove(busyKey);
      }
      _showNotice('审批发送失败，请检查网络连接后重试', isError: true);
      _safeNotify();
    }
  }

  String _resolveOfflineTargetNodeId(String id, String? explicitNodeId) {
    final cleanExplicit = explicitNodeId?.trim() ?? '';
    if (cleanExplicit.isNotEmpty) return cleanExplicit;
    final ob = findOutbox(id);
    if (ob != null && ob.nodeId.isNotEmpty) return ob.nodeId;
    for (final q in _fleet.offlineQueue) {
      if (q.id == id && q.nodeId.isNotEmpty) return q.nodeId;
    }
    return _activeNodeId;
  }

  void flushOfflineItem(String id, {String? nodeId}) {
    final targetNodeId = _resolveOfflineTargetNodeId(id, nodeId);
    transport.sendFrame({
      'type': 'flush_offline_item',
      'id': id,
      if (targetNodeId.isNotEmpty) 'nodeId': targetNodeId,
    });
  }

  void dropOfflineItem(String id, {String? nodeId}) {
    final targetNodeId = _resolveOfflineTargetNodeId(id, nodeId);
    transport.sendFrame({
      'type': 'drop_offline_item',
      'id': id,
      if (targetNodeId.isNotEmpty) 'nodeId': targetNodeId,
    });
    _pendingCmds.remove(id)?.timer?.cancel();
    _cancelStatusPoll(id);
    _statusPollAttempts.remove(id);
    _manualStatusChecks.remove(id);
    final ob = findOutbox(id);
    if (ob != null && ob.sessionId.isNotEmpty) {
      _ensureThread(ob.nodeId, ob.sessionId)
          .messages
          .removeWhere((m) => m.retryCmdId == id);
    }
    _outbox.removeWhere((x) => x.cmdId == id);
    _draftTurns.removeWhere((t) => t.cmdId == id);
    _fleet = PaFleetState(
      nodes: _fleet.nodes,
      offlineQueue: _fleet.offlineQueue
          .where((q) => !(q.id == id && (targetNodeId.isEmpty || q.nodeId == targetNodeId)))
          .toList(),
    );
    unawaited(_persistOutbox());
    _safeNotify();
  }

  void _clearDiffState({String cwd = ''}) {
    _diffReqGen += 1;
    _diffOverview = PaDiffOverview(ok: true, cwd: cwd, branch: '', files: const []);
    _diffPatches.clear();
    _selectedDiffPath = '';
    _diffStaged = false;
    _diffLoading = false;
  }

  void loadDiff({bool? staged}) {
    if (_activeNodeId.isEmpty) return;
    if (staged != null) _diffStaged = staged;
    _diffReqGen += 1;
    final myReqGen = _diffReqGen;
    _diffLoading = true;
    _selectedDiffPath = '';
    _diffPatches.clear();
    _safeNotify();
    final sent = _sendCommand(
      'get_diff',
      {if (currentCwd.isNotEmpty) 'cwd': currentCwd},
      reqGen: myReqGen,
    );
    if (sent.isEmpty) {
      _diffLoading = false;
      _diffOverview = PaDiffOverview(
        ok: false,
        cwd: currentCwd,
        branch: '',
        files: const [],
        error: '连接未就绪，请重连后刷新',
      );
      _safeNotify();
    }
  }

  void setDiffStaged(bool staged) {
    if (_diffStaged == staged) return;
    _diffStaged = staged;
    if (_selectedDiffPath.isNotEmpty) {
      loadDiffFile(_selectedDiffPath, staged: staged);
    } else {
      _safeNotify();
    }
  }

  void loadDiffFile(
    String filePath, {
    bool staged = false,
    bool forceRefresh = false,
  }) {
    final fp = filePath.trim();
    if (_activeNodeId.isEmpty || fp.isEmpty) return;
    _selectedDiffPath = fp;
    _diffStaged = staged;
    final cacheKey = PaController.diffPatchCacheKey(fp, staged: staged);
    final cached = _diffPatches[cacheKey];
    if (!forceRefresh && cached != null && !cached.loading && cached.error.isEmpty) {
      _safeNotify();
      return;
    }
    _diffPatches[cacheKey] = (loading: true, patch: '', truncated: false, error: '');
    _safeNotify();
    final sent = _sendCommand(
      'get_diff_file',
      {
        if (currentCwd.isNotEmpty) 'cwd': currentCwd,
        'filePath': fp,
        'staged': staged,
      },
      filePath: fp,
      staged: staged,
      reqGen: _diffReqGen,
    );
    if (sent.isEmpty) {
      _diffPatches[cacheKey] = (
        loading: false,
        patch: '',
        truncated: false,
        error: '连接未就绪，请重连后重试',
      );
      _safeNotify();
    }
  }

  /// 清空远端文件树与文件预览缓存，并推进请求代际防止慢响应回写
  void clearFileBrowserCache({bool notify = true}) {
    _filesReqGen += 1;
    _fileReadReqGen += 1;
    _filesLoading = false;
    _currentFilesDirPath = '';
    _filesOverview = const PaRemoteFilesOverview(ok: true, root: '', dirPath: '', nodes: []);
    _filesCacheByDir.clear();
    _selectedFilePath = '';
    _fileContent = const PaRemoteFileReadState.empty();
    _fileReadCache.clear();
    _pendingCmds.removeWhere((_, p) {
      if (p.action == 'list_files' || p.action == 'read_file') {
        p.timer?.cancel();
        return true;
      }
      return false;
    });
    if (notify) _safeNotify();
  }

  /// 加载当前节点工作区目录树（对齐 node-downlink.ts list_files）
  void loadFiles({
    String dirPath = '',
    int maxDepth = 2,
    bool forceRefresh = false,
  }) {
    if (_activeNodeId.isEmpty) return;
    final cleanDir = dirPath
        .trim()
        .replaceAll('\\', '/')
        .replaceAll(RegExp(r'^/+|/+$'), '');
    final clampedDepth = maxDepth.clamp(1, 3);
    _filesReqGen += 1;
    final myReqGen = _filesReqGen;
    _currentFilesDirPath = cleanDir;

    if (!forceRefresh && _filesCacheByDir.containsKey(cleanDir)) {
      _filesOverview = _filesCacheByDir[cleanDir]!;
      _filesLoading = false;
      _safeNotify();
      return;
    }

    if (_filesOverview.dirPath != cleanDir) {
      _filesOverview = PaRemoteFilesOverview(
        ok: true,
        root: _filesOverview.root,
        dirPath: cleanDir,
        nodes: const [],
      );
    }
    _filesLoading = true;
    _safeNotify();
    final sent = _sendCommand(
      'list_files',
      {
        if (currentCwd.isNotEmpty) 'cwd': currentCwd,
        if (cleanDir.isNotEmpty) 'dirPath': cleanDir,
        'maxDepth': clampedDepth,
      },
      dirPath: cleanDir,
      reqGen: myReqGen,
    );
    if (sent.isEmpty) {
      _filesLoading = false;
      _filesOverview = PaRemoteFilesOverview(
        ok: false,
        root: _filesOverview.root,
        dirPath: cleanDir,
        nodes: const [],
        error: '连接未就绪，请重连后刷新',
      );
      _safeNotify();
    }
  }

  /// 加载当前节点工作区单个只读文件（对齐 node-downlink.ts read_file）
  void loadFileContent(String filePath, {bool forceRefresh = false}) {
    final fp = filePath
        .trim()
        .replaceAll('\\', '/')
        .replaceFirst(RegExp(r'^/+'), '');
    if (_activeNodeId.isEmpty || fp.isEmpty) return;
    _fileReadReqGen += 1;
    final myReqGen = _fileReadReqGen;
    _selectedFilePath = fp;

    if (!forceRefresh && _fileReadCache.containsKey(fp)) {
      _fileContent = _fileReadCache[fp]!;
      _safeNotify();
      return;
    }

    _fileContent = PaRemoteFileReadState.loading(fp);
    _safeNotify();
    final sent = _sendCommand(
      'read_file',
      {
        if (currentCwd.isNotEmpty) 'cwd': currentCwd,
        'filePath': fp,
      },
      filePath: fp,
      reqGen: myReqGen,
    );
    if (sent.isEmpty) {
      _fileContent = PaRemoteFileReadState.errorState(
        relPath: fp,
        error: '连接未就绪，请重连后重试',
      );
      _safeNotify();
    }
  }

  Future<void> refreshDevices() async {
    if (_token.isEmpty || _relayUrl.isEmpty) return;
    final myAuthGen = _authGen;
    _loadingDevices = true;
    _safeNotify();
    try {
      final res = await transport.listDevices(relayUrl: _relayUrl, token: _token);
      if (_disposed || _authGen != myAuthGen) return;
      _devices = res.devices;
      _pendingPairs = res.pendingPairs;
    } catch (err) {
      if (_disposed || _authGen != myAuthGen) return;
      _showNotice('刷新设备失败: $err');
    } finally {
      if (!_disposed && _authGen == myAuthGen) {
        _loadingDevices = false;
        _safeNotify();
      }
    }
  }

  Future<void> generatePairCodeForOtherDevice() async {
    if (_token.isEmpty || _relayUrl.isEmpty) return;
    final myAuthGen = _authGen;
    try {
      final ticket = await transport.createPairTicket(
        relayUrl: _relayUrl,
        token: _token,
        deviceId: _deviceId,
      );
      if (_disposed || _authGen != myAuthGen) return;
      _issuedTicket = ticket;
      _showNotice('已生成 6 位配对码: ${_issuedTicket!.pairCode}');
      _safeNotify();
    } catch (err) {
      if (_disposed || _authGen != myAuthGen) return;
      _showNotice('生成配对码失败: $err');
    }
  }

  Future<void> approvePendingPair(String pairId) async {
    final myAuthGen = _authGen;
    try {
      await transport.approvePair(relayUrl: _relayUrl, token: _token, pairId: pairId);
      if (_disposed || _authGen != myAuthGen) return;
      _showNotice('已批准设备接入');
      await refreshDevices();
    } catch (err) {
      if (_disposed || _authGen != myAuthGen) return;
      _showNotice('批准失败: $err');
    }
  }

  Future<void> rejectPendingPair(String pairId) async {
    final myAuthGen = _authGen;
    try {
      await transport.rejectPair(relayUrl: _relayUrl, token: _token, pairId: pairId);
      if (_disposed || _authGen != myAuthGen) return;
      await refreshDevices();
    } catch (err) {
      if (_disposed || _authGen != myAuthGen) return;
      _showNotice('拒绝失败: $err');
    }
  }

  Future<void> revokeAuthorizedDevice(String deviceId) async {
    final myAuthGen = _authGen;
    try {
      await transport.revokeDevice(relayUrl: _relayUrl, token: _token, deviceId: deviceId);
      if (_disposed || _authGen != myAuthGen) return;
      if (deviceId == _deviceId) {
        await logout();
        return;
      }
      _showNotice('已吊销设备授权');
      await refreshDevices();
    } catch (err) {
      if (_disposed || _authGen != myAuthGen) return;
      _showNotice('撤销失败: $err');
    }
  }
}
