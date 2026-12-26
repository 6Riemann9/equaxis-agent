part of 'pa_controller.dart';

/// 控制面命令回执处理、节点流式事件归并与线程缓存持久化
extension PaControllerResults on PaController {
  void _onCmdResult(Map<String, dynamic> frame) {
    final cmdId = frame['cmdId']?.toString() ?? '';
    if (cmdId.isNotEmpty && _isStaleAuthCmdId(cmdId)) return;
    _PendingCommand? req = cmdId.isNotEmpty ? _pendingCmds.remove(cmdId) : null;
    final rawAction = frame['action']?.toString() ?? '';
    // 兼容旧版中继将 approve_action 的 cmdId 重写为 app_* 时按 nodeId 回退匹配
    if (req == null &&
        rawAction == 'resolve_approval' &&
        (cmdId.isEmpty || cmdId.startsWith('app_'))) {
      final frameNodeId = frame['nodeId']?.toString() ?? '';
      String? matchedKey;
      for (final entry in _pendingCmds.entries) {
        if (entry.value.action == 'resolve_approval' &&
            (frameNodeId.isEmpty || entry.value.nodeId == frameNodeId)) {
          matchedKey = entry.key;
          break;
        }
      }
      if (matchedKey != null) {
        req = _pendingCmds.remove(matchedKey);
      }
    }
    req?.timer?.cancel();
    if (req != null && req.authGen != _authGen) return;

    final ok = frame['ok'] == true;
    final action = rawAction.isNotEmpty ? rawAction : (req?.action ?? '');
    final nodeId = frame['nodeId']?.toString() ?? req?.nodeId ?? _activeNodeId;
    final data = frame['data'] is Map
        ? (frame['data'] as Map).map((k, v) => MapEntry(k.toString(), v))
        : <String, dynamic>{};

    if (action == 'resolve_approval') {
      if (cmdId.isNotEmpty && req == null) return;
      final targetApprovalId = (req?.approvalId.isNotEmpty == true)
          ? req!.approvalId
          : (data['approvalId']?.toString() ?? frame['approvalId']?.toString() ?? '');
      final busyKey = PaController._approvalKey(nodeId, targetApprovalId);
      if (targetApprovalId.isNotEmpty) {
        final stillPending = _pendingCmds.values.any(
          (other) =>
              other.action == 'resolve_approval' &&
              other.nodeId == nodeId &&
              other.approvalId == targetApprovalId,
        );
        if (!stillPending) {
          _busyApprovalIds.remove(busyKey);
          _busyApprovalIds.remove(targetApprovalId);
        }
      }
      if (ok) {
        if (targetApprovalId.isNotEmpty) {
          _liveApprovals[nodeId]?.remove(targetApprovalId);
          _resolvedApprovalAt[busyKey] = DateTime.now().millisecondsSinceEpoch;
        }
      } else {
        final err = frame['error']?.toString().trim() ?? '';
        _showNotice(err.isNotEmpty ? '审批处理失败：$err' : '审批处理失败，请重试', isError: true);
      }
      _safeNotify();
      return;
    }

    if (action == 'get_status') {
      _isSyncing = false;
      _safeNotify();
      return;
    }

    if (action == 'set_mode') {
      if (cmdId.isNotEmpty && req == null) return;
      if (req != null && req.navGen != null && req.navGen != _navGen) return;
      if (nodeId != _activeNodeId) return;
      if (!ok) {
        if (req != null && req.prevValue.isNotEmpty) {
          _permissionMode = normalizePermissionMode(req.prevValue);
        }
        final err = frame['error']?.toString().trim() ?? '';
        _showNotice(err.isNotEmpty ? '权限模式切换失败：$err' : '权限模式切换失败，已回滚', isError: true);
      } else {
        final confirmed = data['permissionMode']?.toString().trim() ?? '';
        if (confirmed.isNotEmpty) {
          _permissionMode = normalizePermissionMode(confirmed);
        }
      }
      _safeNotify();
      return;
    }

    if (action == 'set_model') {
      if (cmdId.isNotEmpty && req == null) return;
      if (req != null && req.navGen != null && req.navGen != _navGen) return;
      if (nodeId != _activeNodeId) return;
      if (!ok) {
        if (req != null) {
          _selectedModelKey = req.prevValue;
        }
        final err = frame['error']?.toString().trim() ?? '';
        _showNotice(err.isNotEmpty ? '模型切换失败：$err' : '模型切换失败，已回滚', isError: true);
      }
      _safeNotify();
      return;
    }

    if (action == 'abort_session') {
      if (cmdId.isNotEmpty && req == null) return;
      if (!ok) {
        final err = frame['error']?.toString().trim() ?? '';
        _showNotice(err.isNotEmpty ? '中止失败：$err' : '中止失败，请重试', isError: true);
        _safeNotify();
      }
      return;
    }

    if (action == 'list_sessions') {
      if (cmdId.isNotEmpty && req == null) return;
      if (req != null &&
          ((req.navGen != null && req.navGen != _navGen) ||
              (req.cwd.isNotEmpty &&
                  nodeId == _activeNodeId &&
                  normalizeWorkspacePathKey(req.cwd) != normalizeWorkspacePathKey(currentCwd)))) {
        return;
      }
      _isSyncing = false;
      if (ok && data['sessions'] is List) {
        _sessionsByNode[nodeId] = (data['sessions'] as List)
            .whereType<Map>()
            .map((e) => PaSessionSummary.fromJson(e.map((k, v) => MapEntry(k.toString(), v))))
            .toList();
      }
      _safeNotify();
      return;
    }

    if (action == 'get_models') {
      if (cmdId.isNotEmpty && req == null) return;
      if (req != null &&
          ((req.navGen != null && req.navGen != _navGen) ||
              (req.cwd.isNotEmpty &&
                  nodeId == _activeNodeId &&
                  normalizeWorkspacePathKey(req.cwd) != normalizeWorkspacePathKey(currentCwd)))) {
        return;
      }
      if (ok && data['models'] is List) {
        final seenKeys = <String>{};
        final list = <PaModelDescriptor>[];
        for (final e in (data['models'] as List).whereType<Map>()) {
          final desc = PaModelDescriptor.fromJson(e.map((k, v) => MapEntry(k.toString(), v)));
          if (seenKeys.add(desc.key)) list.add(desc);
        }
        final dp = data['defaultProvider']?.toString() ?? '';
        final dm = data['defaultModel']?.toString() ?? '';
        _modelsByNode[nodeId] = (
          models: list,
          defaultKey: dp.isNotEmpty && dm.isNotEmpty ? '$dp::$dm' : '',
        );
        if (nodeId == _activeNodeId && _selectedModelKey.isEmpty && dp.isNotEmpty && dm.isNotEmpty) {
          _selectedModelKey = '$dp::$dm';
        }
      }
      _safeNotify();
      return;
    }

    if (action == 'resume_session') {
      String firstNonEmpty(List<dynamic> candidates) {
        for (final c in candidates) {
          final s = c?.toString().trim() ?? '';
          if (s.isNotEmpty) return s;
        }
        return '';
      }

      final sid = firstNonEmpty([data['sessionId'], req?.sessionId, activeSessionId]);
      if (sid.isEmpty) return;
      if (!ok || data['snapshotRequired'] == true) {
        final th = _ensureThread(nodeId, sid);
        if (ok && data['snapshotRequired'] == true) {
          final nextStreamId = data['streamId']?.toString().trim() ?? '';
          final rawLastSeq = data['lastSeq'];
          final parsedLastSeq = rawLastSeq is int
              ? rawLastSeq
              : (rawLastSeq is num && rawLastSeq.isFinite ? rawLastSeq.toInt() : 0);
          _streamSeqGuard.resetSession(sid, nodeId: nodeId);
          if (nextStreamId.isNotEmpty && parsedLastSeq >= 0) {
            th.streamId = nextStreamId;
            th.lastSeq = parsedLastSeq;
            if (parsedLastSeq > 0) {
              _streamSeqGuard.acceptStreamSeq(sid, nextStreamId, parsedLastSeq, nodeId: nodeId);
            }
          } else {
            th.streamId = '';
            th.lastSeq = 0;
          }
        }
        _sendRawCommand(
          cmdId: _nextCmdId(),
          action: 'get_session_history',
          nodeId: nodeId,
          sessionId: sid,
          navGen: _navGen,
          payload: {
            'sessionId': sid,
            if (th.sessionFile.isNotEmpty) 'sessionFile': th.sessionFile,
            'limit': 40,
          },
        );
        return;
      }
      final fallbackStreamId = data['streamId']?.toString() ?? '';
      final events = data['events'] is List ? data['events'] as List : const [];
      for (final item in events) {
        if (item is Map) {
          final map = item.map((k, v) => MapEntry(k.toString(), v));
          if ((map['streamId']?.toString() ?? '').isEmpty && fallbackStreamId.isNotEmpty) {
            map['streamId'] = fallbackStreamId;
          }
          map['sessionId'] = sid;
          onNodeEvent(nodeId, PaStreamEvent.fromJson(map));
        }
      }
      _safeNotify();
      return;
    }

    if (action == 'dispatch_status') {
      if (cmdId.isNotEmpty && req == null) return;
      String firstNonEmpty(List<dynamic> candidates) {
        for (final c in candidates) {
          final s = c?.toString().trim() ?? '';
          if (s.isNotEmpty) return s;
        }
        return '';
      }

      final resultMap = data['result'] is Map
          ? (data['result'] as Map).map((k, v) => MapEntry(k.toString(), v))
          : const <String, dynamic>{};
      final checkId = firstNonEmpty([data['cmdId'], req?.checkCmdId]);
      if (checkId.isEmpty) return;
      final isManual = _manualStatusChecks.remove(checkId);
      if (!ok) {
        final err = frame['error']?.toString() ?? '';
        if (isManual) {
          _showNotice(err.isNotEmpty ? '核对失败：$err' : '核对失败，请稍后重试');
        }
        _safeNotify();
        return;
      }

      final st = data['status']?.toString() ?? 'unknown';
      final ob = findOutbox(checkId);
      final targetNodeId = (ob != null && ob.nodeId.isNotEmpty) ? ob.nodeId : nodeId;
      final sid = firstNonEmpty([data['sessionId'], resultMap['sessionId'], ob?.sessionId, req?.sessionId]);
      final turnId = firstNonEmpty([data['turnId'], ob?.turnId]);
      final sFile = firstNonEmpty([data['sessionFile'], resultMap['sessionFile'], ob?.sessionFile]);
      final cwd = firstNonEmpty([data['cwd'], resultMap['cwd'], ob?.cwd]);

      if (st == 'completed') {
        _cancelStatusPoll(checkId);
        _statusPollAttempts.remove(checkId);
        if (sid.isNotEmpty) {
          final bound = _bindOutboxToSession(
            cmdId: checkId,
            nodeId: targetNodeId,
            sessionId: sid,
            turnId: turnId,
            sessionFile: sFile,
            cwd: cwd,
            removeFromOutbox: true,
          );
          bound.thread.isRunning = false;
          bound.thread.loadingHistory = true;
          _sendRawCommand(
            cmdId: _nextCmdId(),
            action: 'get_session_history',
            nodeId: targetNodeId,
            sessionId: sid,
            cwd: cwd,
            navGen: _navGen,
            payload: {
              'sessionId': sid,
              if (bound.thread.sessionFile.isNotEmpty) 'sessionFile': bound.thread.sessionFile,
              'limit': 40,
            },
          );
        } else {
          _outbox.removeWhere((x) => x.cmdId == checkId);
          unawaited(_persistOutbox());
          _draftTurns.removeWhere((t) => t.cmdId == checkId);
        }
        if (isManual) {
          _showNotice('核对结果：任务已完成');
        }
      } else if (st == 'failed') {
        final failedErr = firstNonEmpty([data['error'], resultMap['error']]);
        _onDispatchError(
          targetNodeId,
          checkId,
          sid,
          failedErr.isNotEmpty ? failedErr : '对端执行失败',
        );
        return;
      } else if (st == 'running' ||
          st == 'preparing_runtime' ||
          st == 'received' ||
          st == 'queued' ||
          st == 'bound') {
        if (sid.isNotEmpty) {
          final bound = _bindOutboxToSession(
            cmdId: checkId,
            nodeId: targetNodeId,
            sessionId: sid,
            turnId: turnId,
            sessionFile: sFile,
            cwd: cwd,
            stage: st,
          );
          if (st == 'running' || st == 'bound') {
            bound.thread.isRunning = true;
          }
          if (!bound.thread.loadedOnce && !bound.thread.loadingHistory) {
            bound.thread.loadingHistory = true;
            _sendRawCommand(
              cmdId: _nextCmdId(),
              action: 'get_session_history',
              nodeId: targetNodeId,
              sessionId: sid,
              cwd: cwd,
              navGen: _navGen,
              payload: {
                'sessionId': sid,
                if (bound.thread.sessionFile.isNotEmpty) 'sessionFile': bound.thread.sessionFile,
                'limit': 40,
              },
            );
          }
        } else {
          if (ob != null) {
            ob.stage = st;
            ob.error = '';
            unawaited(_persistOutbox());
          }
          for (final dt in _draftTurns) {
            if (dt.cmdId == checkId && dt.stage != 'bound') {
              dt.stage = st;
              dt.error = '';
            }
          }
        }
        _scheduleStatusPoll(checkId, targetNodeId);
        if (isManual) {
          _showNotice('核对结果：${stageDisplayLabel(st)}');
        }
      } else {
        _cancelStatusPoll(checkId);
        _statusPollAttempts.remove(checkId);
        final inOfflineQueue = _fleet.offlineQueue.any(
          (q) => q.id == checkId && (q.nodeId.isEmpty || targetNodeId.isEmpty || q.nodeId == targetNodeId),
        );
        if (inOfflineQueue) {
          if (ob != null) {
            ob.stage = 'queued';
            ob.error = '';
            unawaited(_persistOutbox());
          }
          for (final dt in _draftTurns) {
            if (dt.cmdId == checkId) {
              dt.stage = 'queued';
              dt.error = '';
            }
          }
          _scheduleStatusPoll(checkId, targetNodeId);
          if (isManual) {
            _showNotice('核对结果：仍在离线队列等待节点接收');
          }
        } else {
          if (ob != null) {
            ob.stage = 'unknown';
            ob.error = '对端未找到该任务记录';
            unawaited(_persistOutbox());
          }
          PaDraftTurn? draft;
          for (final dt in _draftTurns) {
            if (dt.cmdId == checkId) {
              draft = dt;
              dt.stage = 'unknown';
              dt.error = '';
            }
          }
          if (draft == null && sid.isNotEmpty) {
            final th = _ensureThread(targetNodeId, sid);
            if (!th.messages.any((m) => m.id == 'unk_$checkId')) {
              th.messages.add(
                PaChatMessage(
                  id: 'unk_$checkId',
                  role: 'system',
                  text: '状态不明：对端未找到该任务记录，请核对后决定是否手动重试',
                  isError: false,
                  retryCmdId: checkId,
                  timestamp: DateTime.now().millisecondsSinceEpoch,
                ),
              );
              _persistTailCache();
            }
          }
          if (isManual) {
            _showNotice('核对结果：未找到记录，可点击重试');
          }
        }
      }
      _safeNotify();
      return;
    }

    if (action == 'get_session_history') {
      if (cmdId.isNotEmpty && req == null) return;
      String firstNonEmpty(List<dynamic> candidates) {
        for (final c in candidates) {
          final s = c?.toString().trim() ?? '';
          if (s.isNotEmpty) return s;
        }
        return '';
      }

      final sid = firstNonEmpty([data['sessionId'], req?.sessionId, activeSessionId]);
      if (sid.isEmpty) return;
      final th = _ensureThread(nodeId, sid);
      th.loadingHistory = false;
      th.loadedOnce = true;
      if (!ok) {
        _showNotice(frame['error']?.toString() ?? '历史加载失败');
        _safeNotify();
        return;
      }
      if (data['sessionFile'] != null) th.sessionFile = data['sessionFile'].toString();
      if (data['cwd'] != null) th.cwd = data['cwd'].toString();
      if (data['permissionMode'] != null &&
          nodeId == _activeNodeId &&
          sid == activeSessionId &&
          req != null &&
          req.navGen == _navGen) {
        _permissionMode = normalizePermissionMode(data['permissionMode'].toString());
      }
      final inc = (data['messages'] is List ? data['messages'] as List : const [])
          .whereType<Map>()
          .map((e) => PaChatMessage.fromJson(e.map((k, v) => MapEntry(k.toString(), v))))
          .toList();
      final total = int.tryParse((data['total'] ?? data['totalMessages'] ?? inc.length).toString()) ?? inc.length;
      if (req?.older == true) {
        final existingIds = th.messages.map((m) => m.id).toSet();
        th.messages.insertAll(0, inc.where((m) => !existingIds.contains(m.id)));
        th.loadedStart = (th.loadedStart - inc.length).clamp(0, total);
      } else {
        final incIds = inc.map((m) => m.id).toSet();
        final incCmdIds = inc
            .where((m) => m.cmdId.isNotEmpty)
            .map((m) => m.cmdId)
            .toSet();
        final pendingOutboxIds = _outbox
            .where((ob) => ob.nodeId == nodeId && ob.sessionId == sid)
            .map((ob) => ob.cmdId)
            .toSet();
        final tail = <PaChatMessage>[];
        for (final m in th.messages) {
          if (incIds.contains(m.id)) continue;
          final isLiveStream = th.isRunning && m.streaming;
          final isPendingOutboxUser = m.cmdId.isNotEmpty &&
              pendingOutboxIds.contains(m.cmdId) &&
              !incCmdIds.contains(m.cmdId);
          final isPendingOutboxBanner = m.retryCmdId.isNotEmpty &&
              pendingOutboxIds.contains(m.retryCmdId) &&
              !incCmdIds.contains(m.retryCmdId);
          if (isLiveStream || isPendingOutboxUser || isPendingOutboxBanner) {
            tail.add(m);
          }
        }
        th.messages
          ..clear()
          ..addAll(inc)
          ..addAll(tail);
        for (final ob in _outbox) {
          if (ob.nodeId == nodeId && ob.sessionId == sid && !incCmdIds.contains(ob.cmdId)) {
            _reconcileBoundOutboxIntoThread(ob);
          }
        }
        th.loadedStart = (total - inc.length).clamp(0, total);
      }
      th.hasMore = data['hasMore'] == true || data['hasMoreBefore'] == true || th.loadedStart > 0;
      _persistTailCache();
      _safeNotify();
      return;
    }

    if (action == 'dispatch_task' || action == 'send_prompt') {
      if (ok && (frame['queuedOffline'] == true || data['queuedOffline'] == true)) {
        final ob = findOutbox(cmdId);
        if (ob != null) {
          ob.stage = 'queued';
          unawaited(_persistOutbox());
        }
        for (final dt in _draftTurns) {
          if (dt.cmdId == cmdId) dt.stage = 'queued';
        }
        _showNotice('节点离线，已加入中继离线队列');
        _safeNotify();
        return;
      }
      final sid = data['sessionId']?.toString() ?? '';
      if (ok && sid.isNotEmpty) {
        final matchedOutbox = findOutbox(cmdId);
        _cancelStatusPoll(cmdId);
        _statusPollAttempts.remove(cmdId);
        _manualStatusChecks.remove(cmdId);
        _draftTurns.removeWhere((t) => t.cmdId == cmdId);
        _outbox.removeWhere((x) => x.cmdId == cmdId);
        unawaited(_persistOutbox());

        final th = _ensureThread(nodeId, sid);
        final sf = data['sessionFile']?.toString() ?? '';
        final cwd = data['cwd']?.toString() ?? '';
        if (sf.isNotEmpty) th.sessionFile = sf;
        if (cwd.isNotEmpty) th.cwd = cwd;

        final uMsg = req?.userMsg;
        if (uMsg != null && !th.messages.any((m) => m.id == uMsg.id)) {
          final insertIdx = th.messages.indexWhere(
            (m) => m.role == 'assistant' && m.timestamp >= uMsg.timestamp - 2000,
          );
          if (insertIdx >= 0) {
            th.messages.insert(insertIdx, uMsg);
          } else {
            th.messages.add(uMsg);
          }
        }
        final cwdKey = normalizeWorkspacePathKey(cwd);
        final activeCwdKey = normalizeWorkspacePathKey(currentCwd);
        final matchesActiveCwd =
            (cwdKey.isNotEmpty && activeCwdKey.isNotEmpty && cwdKey == activeCwdKey) ||
            (matchedOutbox != null && (cwdKey.isEmpty || activeCwdKey.isEmpty));
        final sameView = req?.navGen != null
            ? req!.navGen == _navGen
            : (req == null && activeSessionId.isEmpty && matchesActiveCwd);
        if (nodeId == _activeNodeId && sameView && (activeSessionId.isEmpty || activeSessionId == sid)) {
          _sessionByNode[nodeId] = sid;
          unawaited(store.saveSessionByNode(_sessionByNode));
          _syncNode(nodeId);
        }
        if (req?.boundShown != true) {
          _showNotice(
            data['reused'] == true
                ? '⚡ 同会话续聊'
                : data['warmHit'] == true
                    ? '⚡ 热池命中'
                    : '已派发',
          );
        }
        _persistTailCache();
        _safeNotify();
        return;
      }
      if (!ok) {
        _onDispatchError(
          nodeId,
          cmdId,
          req?.sessionId ?? '',
          frame['error']?.toString() ?? '未知错误',
        );
      }
      return;
    }

    if (action == 'get_diff') {
      if (req == null ||
          req.nodeId != _activeNodeId ||
          req.navGen != _navGen ||
          (req.reqGen != null && req.reqGen != _diffReqGen) ||
          (req.cwd.isNotEmpty &&
              normalizeWorkspacePathKey(req.cwd) != normalizeWorkspacePathKey(currentCwd))) {
        return;
      }
      _diffLoading = false;
      if (!ok) {
        _diffOverview = PaDiffOverview(
          ok: false,
          cwd: currentCwd,
          branch: '',
          files: const [],
          error: frame['error']?.toString() ?? '获取 Diff 失败',
        );
        _safeNotify();
        return;
      }
      _diffOverview = PaDiffOverview.fromJson(data);
      if (_diffOverview.files.isNotEmpty) {
        loadDiffFile(_diffOverview.files.first.path, staged: _diffStaged);
      }
      _safeNotify();
      return;
    }

    if (action == 'get_diff_file') {
      if (req == null ||
          req.nodeId != _activeNodeId ||
          req.navGen != _navGen ||
          (req.reqGen != null && req.reqGen != _diffReqGen) ||
          (req.cwd.isNotEmpty &&
              normalizeWorkspacePathKey(req.cwd) != normalizeWorkspacePathKey(currentCwd))) {
        return;
      }
      final fp = data['filePath']?.toString().trim().isNotEmpty == true
          ? data['filePath'].toString().trim()
          : req.filePath;
      if (fp.isEmpty) return;
      final resultEntry = ok
          ? (
              loading: false,
              patch: data['patch']?.toString() ?? '',
              truncated: data['truncated'] == true,
              error: '',
            )
          : (
              loading: false,
              patch: '',
              truncated: false,
              error: frame['error']?.toString() ?? '读取补丁失败',
            );
      final cacheKey = PaController.diffPatchCacheKey(fp, staged: req.staged);
      _diffPatches[cacheKey] = resultEntry;
      if (req.filePath.isNotEmpty && req.filePath != fp) {
        _diffPatches[PaController.diffPatchCacheKey(req.filePath, staged: req.staged)] =
            resultEntry;
      }
      _safeNotify();
      return;
    }

    if (action == 'list_files') {
      if (req == null ||
          req.nodeId != _activeNodeId ||
          req.navGen != _navGen ||
          req.reqGen != _filesReqGen ||
          (req.cwd.isNotEmpty &&
              normalizeWorkspacePathKey(req.cwd) != normalizeWorkspacePathKey(currentCwd))) {
        return;
      }
      _filesLoading = false;
      if (!ok) {
        _filesOverview = PaRemoteFilesOverview(
          ok: false,
          root: _filesOverview.root,
          dirPath: req.dirPath,
          nodes: const [],
          error: frame['error']?.toString() ?? '获取目录树失败',
        );
        _safeNotify();
        return;
      }
      final parsed = PaRemoteFilesOverview.fromJson(data);
      _filesOverview = parsed;
      if (parsed.ok) {
        _filesCacheByDir[parsed.dirPath] = parsed;
        if (req.dirPath != parsed.dirPath) {
          _filesCacheByDir[req.dirPath] = parsed;
        }
        while (_filesCacheByDir.length > 32) {
          _filesCacheByDir.remove(_filesCacheByDir.keys.first);
        }
      }
      _safeNotify();
      return;
    }

    if (action == 'read_file') {
      if (req == null ||
          req.nodeId != _activeNodeId ||
          req.navGen != _navGen ||
          req.reqGen != _fileReadReqGen ||
          (req.cwd.isNotEmpty &&
              normalizeWorkspacePathKey(req.cwd) != normalizeWorkspacePathKey(currentCwd))) {
        return;
      }
      if (!ok) {
        _fileContent = PaRemoteFileReadState.errorState(
          relPath: req.filePath,
          error: frame['error']?.toString() ?? '读取文件失败',
        );
        _safeNotify();
        return;
      }
      final parsed = PaRemoteFileReadState.fromJson(
        data,
        fallbackPath: req.filePath,
        fallbackError: frame['error']?.toString() ?? '读取文件失败',
      );
      _fileContent = parsed;
      if (parsed.hasFile) {
        _fileReadCache.remove(req.filePath);
        _fileReadCache[req.filePath] = parsed;
        if (parsed.relPath.isNotEmpty && parsed.relPath != req.filePath) {
          _fileReadCache.remove(parsed.relPath);
          _fileReadCache[parsed.relPath] = parsed;
        }
        while (_fileReadCache.length > 24) {
          _fileReadCache.remove(_fileReadCache.keys.first);
        }
      }
      _safeNotify();
    }
  }

  /// 直接公开给单测与内部事件循环使用（统一走 StreamSeqDeduplicator 去重）
  void onNodeEvent(String nodeId, PaStreamEvent ev) {
    _ingestNodeEvent(nodeId, ev);
  }

  void _applyNodeEvent(String nodeId, String sid, PaStreamEvent ev) {
    final th = _ensureThread(nodeId, sid);

    PaChatMessage getAssistant(String messageId, [String label = '']) {
      if (messageId.isNotEmpty) {
        for (final m in th.messages) {
          if (m.id == messageId) {
            if (label.isNotEmpty) m.modelLabel = label;
            return m;
          }
        }
      }
      if (th.messages.isNotEmpty &&
          th.messages.last.role == 'assistant' &&
          th.messages.last.streaming) {
        if (label.isNotEmpty) th.messages.last.modelLabel = label;
        return th.messages.last;
      }
      final created = PaChatMessage(
        id: messageId.isNotEmpty ? messageId : 'a_${DateTime.now().microsecondsSinceEpoch}',
        role: 'assistant',
        text: '',
        timestamp: DateTime.now().millisecondsSinceEpoch,
        streaming: true,
        modelLabel: label.isNotEmpty ? label : th.modelLabel,
      );
      th.messages.add(created);
      return created;
    }

    switch (ev.type) {
      case 'status':
        th.isRunning = ev.raw['isRunning'] == true;
        if (!th.isRunning) {
          for (final m in th.messages) {
            m.streaming = false;
            for (final t in m.tools) {
              if (t.status == 'running') t.status = 'done';
            }
          }
        }
        return;
      case 'message_start':
        th.isRunning = true;
        getAssistant(ev.messageId, ev.raw['modelLabel']?.toString() ?? '');
        return;
      case 'thinking_delta':
      case 'thinking':
        final d = ev.raw['delta']?.toString() ?? ev.raw['thinking']?.toString() ?? '';
        if (d.isEmpty) return;
        th.isRunning = true;
        getAssistant(ev.messageId).thinking += d;
        return;
      case 'text_delta':
        if (ev.delta.isEmpty) return;
        th.isRunning = true;
        getAssistant(ev.messageId).text += ev.delta;
        return;
      case 'tool_start':
      case 'tool_execution_start':
        th.isRunning = true;
        final m = getAssistant(ev.messageId);
        final tid = ev.raw['toolCallId']?.toString() ??
            ev.raw['toolId']?.toString() ??
            't_${DateTime.now().microsecondsSinceEpoch}';
        final tName = ev.raw['toolName']?.toString() ?? ev.raw['name']?.toString() ?? 'tool';
        final args = ev.raw['argsSummary']?.toString() ?? '';
        final existingIdx = m.tools.indexWhere((t) => t.id == tid);
        final nextTool = PaToolExecution(id: tid, name: tName, argsSummary: args, status: 'running');
        if (existingIdx >= 0) {
          m.tools[existingIdx] = nextTool;
        } else {
          m.tools.add(nextTool);
        }
        return;
      case 'tool_update':
      case 'tool_execution_update':
        final tid = ev.raw['toolId']?.toString() ?? ev.raw['toolCallId']?.toString() ?? '';
        for (var i = th.messages.length - 1; i >= 0; i--) {
          for (final t in th.messages[i].tools) {
            if (t.id == tid) {
              t.output = ev.raw['output']?.toString() ?? t.output;
              return;
            }
          }
        }
        return;
      case 'tool_end':
      case 'tool_execution_end':
        final tid = ev.raw['toolId']?.toString() ?? ev.raw['toolCallId']?.toString() ?? '';
        final st = ev.raw['status']?.toString() ??
            (ev.raw['aborted'] == true
                ? 'aborted'
                : ev.raw['isError'] == true
                    ? 'error'
                    : 'done');
        final out = ev.raw['output']?.toString();
        for (var i = th.messages.length - 1; i >= 0; i--) {
          for (final t in th.messages[i].tools) {
            if (t.id == tid) {
              t.status = st;
              if (out != null) t.output = out;
              return;
            }
          }
        }
        return;
      case 'message_end':
        for (final m in th.messages.reversed) {
          if (m.id == ev.messageId || (m.role == 'assistant' && m.streaming)) {
            m.streaming = false;
            if (ev.raw['aborted'] == true) m.aborted = true;
            if (ev.raw['planPending'] == true) m.planPending = true;
            break;
          }
        }
        _persistTailCache();
        return;
      case 'agent_end':
      case 'agent_settled':
        if (ev.type == 'agent_end' && ev.raw['willRetry'] == true) return;
        th.isRunning = false;
        for (final m in th.messages) {
          m.streaming = false;
          for (final t in m.tools) {
            if (t.status == 'running') t.status = 'done';
          }
        }
        if (sid.isNotEmpty) {
          final doneIds = _outbox
              .where(
                (x) =>
                    x.nodeId == nodeId &&
                    x.sessionId == sid &&
                    (x.stage == 'bound' || x.stage == 'running'),
              )
              .map((x) => x.cmdId)
              .toSet();
          if (doneIds.isNotEmpty) {
            for (final id in doneIds) {
              _cancelStatusPoll(id);
              _statusPollAttempts.remove(id);
              _manualStatusChecks.remove(id);
            }
            _outbox.removeWhere((x) => doneIds.contains(x.cmdId));
            _draftTurns.removeWhere((t) => doneIds.contains(t.cmdId));
            unawaited(_persistOutbox());
          }
        }
        _persistTailCache();
        return;
      case 'approval_requested':
        final rawApp = ev.raw['approval'];
        if (rawApp is Map) {
          final item = PaApprovalItem.fromJson(
            rawApp.map((k, v) => MapEntry(k.toString(), v)),
            fallbackNodeId: nodeId,
          );
          if (item.id.isEmpty) return;
          final resolvedAt = _resolvedApprovalAt[PaController._approvalKey(nodeId, item.id)];
          if (resolvedAt != null &&
              DateTime.now().millisecondsSinceEpoch - resolvedAt <= 3000) {
            return;
          }
          _liveApprovals.putIfAbsent(nodeId, () => {})[item.id] = item;
        }
        return;
      case 'approval_resolved':
        final id = ev.raw['id']?.toString() ?? '';
        if (id.isNotEmpty) {
          final scopedKey = PaController._approvalKey(nodeId, id);
          _liveApprovals[nodeId]?.remove(id);
          _busyApprovalIds.remove(scopedKey);
          _busyApprovalIds.remove(id);
          _resolvedApprovalAt[scopedKey] = DateTime.now().millisecondsSinceEpoch;
        }
        return;
      case 'error':
        final msg = ev.raw['message']?.toString() ?? '';
        if (msg.isNotEmpty) {
          th.messages.add(
            PaChatMessage(
              id: 'err_${DateTime.now().microsecondsSinceEpoch}',
              role: 'system',
              text: '[错误] $msg',
              isError: true,
              timestamp: DateTime.now().millisecondsSinceEpoch,
            ),
          );
        }
        return;
    }
  }

  PaThreadState _ensureThread(String nodeId, String sessionId) {
    return _threads.putIfAbsent('$nodeId:$sessionId', () => PaThreadState(sessionId: sessionId));
  }

  void _persistTailCache() {
    final cache = <String, List<PaChatMessage>>{};
    _threads.forEach((key, th) {
      if (th.sessionId == '__node__' || th.messages.isEmpty) return;
      cache[key] = th.messages;
    });
    unawaited(store.saveTailCache(cache));
  }
}
