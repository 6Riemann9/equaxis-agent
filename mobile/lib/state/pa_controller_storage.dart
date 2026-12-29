part of 'pa_controller.dart';

/// 本地存储、草稿保存与跨账号/跨设备未发送存档恢复
extension PaControllerStorage on PaController {
  String _draftContextKey() {
    final sid = activeSessionId.isEmpty ? '__new__' : activeSessionId;
    return '$_activeNodeId:${normalizeWorkspacePathKey(currentCwd)}:$sid';
  }

  String get currentDraftText => _drafts[_draftContextKey()] ?? '';

  Future<bool> _persistOutbox() {
    final op = () async {
      try {
        return await store.saveOutbox(_outbox);
      } catch (_) {
        // 存储层异常时返回 false，避免后台同步产生未捕获异步异常
        return false;
      }
    }();
    _pendingOutboxWrite = _pendingOutboxWrite
        .catchError((_) {})
        .then((_) => op)
        .then((_) {}, onError: (_) {});
    return op;
  }

  Future<bool> _persistDrafts() {
    final op = () async {
      try {
        return await store.saveDrafts(_drafts);
      } catch (_) {
        // 草稿持久化异常时保留内存状态，避免打断输入与派单
        return false;
      }
    }();
    _pendingDraftWrite = _pendingDraftWrite
        .catchError((_) {})
        .then((_) => op)
        .then((_) {}, onError: (_) {});
    return op;
  }

  Future<void> _preserveDraftIfUnchanged(
    String contextKey,
    String text, {
    required String? snapshotBefore,
    required int expectedAuthGen,
  }) async {
    if (_disposed || _authGen != expectedAuthGen || contextKey.isEmpty || text.isEmpty) {
      return;
    }
    // 仅在派单期间用户未进一步改写该上下文草稿时回写，避免旧草稿盖掉用户新提交的编辑内容
    if (_drafts[contextKey] != snapshotBefore) return;
    _drafts[contextKey] = text;
    await _persistDrafts();
  }

  void _reconcileBoundOutboxIntoThread(PaOutboxItem ob) {
    if (ob.sessionId.isEmpty || ob.prompt.isEmpty) return;
    final th = _ensureThread(ob.nodeId, ob.sessionId);
    if (th.cwd.isEmpty && ob.cwd.isNotEmpty) th.cwd = ob.cwd;
    if (th.sessionFile.isEmpty && ob.sessionFile.isNotEmpty) th.sessionFile = ob.sessionFile;

    final expectedUserId = ob.userMsgId.isNotEmpty ? ob.userMsgId : 'u_${ob.cmdId}';
    final hasUserBubble = th.messages.any(
      (m) => m.id == expectedUserId || (m.cmdId.isNotEmpty && m.cmdId == ob.cmdId),
    );
    if (!hasUserBubble) {
      th.messages.add(
        PaChatMessage(
          id: expectedUserId,
          role: 'user',
          text: ob.prompt,
          cmdId: ob.cmdId,
          timestamp: ob.createdAt,
        ),
      );
    }

    if (ob.stage == 'failed' && ob.error.isNotEmpty) {
      if (!th.messages.any((m) => m.retryCmdId == ob.cmdId)) {
        th.messages.add(
          PaChatMessage(
            id: 'err_${ob.cmdId}',
            role: 'system',
            text: '[派单失败] ${ob.error}',
            isError: true,
            retryCmdId: ob.cmdId,
            timestamp: ob.createdAt + 1,
          ),
        );
      }
    } else if (ob.stage == 'unknown') {
      if (!th.messages.any((m) => m.retryCmdId == ob.cmdId)) {
        th.messages.add(
          PaChatMessage(
            id: 'unk_${ob.cmdId}',
            role: 'system',
            text: '状态不明：对端未找到该任务记录，请核对后决定是否手动重试',
            isError: false,
            retryCmdId: ob.cmdId,
            timestamp: ob.createdAt + 1,
          ),
        );
      }
    }
  }

  /// 仅同步更新内存中的草稿映射而不触发异步落盘（用于登出/1008 归档前夕，避免与 clearAccountData 写盘竞态）
  void syncDraftInMemory(
    String contextKey,
    String text, {
    int? expectedAuthGen,
  }) {
    if (_disposed || contextKey.isEmpty) return;
    if (expectedAuthGen != null && expectedAuthGen != _authGen) return;
    if (text.trim().isEmpty) {
      _drafts.remove(contextKey);
    } else {
      _drafts[contextKey] = text;
    }
  }

  Future<void> saveDraftForKey(
    String contextKey,
    String text, {
    int? expectedAuthGen,
  }) async {
    if (_disposed || contextKey.isEmpty) return;
    if (expectedAuthGen != null && expectedAuthGen != _authGen) return;
    syncDraftInMemory(contextKey, text, expectedAuthGen: expectedAuthGen);
    await _persistDrafts();
  }

  Future<void> saveCurrentDraft(String text) => saveDraftForKey(
        _draftContextKey(),
        text,
        expectedAuthGen: _authGen,
      );

  /// 将远端文件路径以 `@<relPath>` 形式追加至当前上下文草稿，并通知聊天输入框同步
  Future<void> appendFileReferenceToDraft(String relPath) async {
    final clean = relPath.trim().replaceAll('\\', '/').replaceFirst(RegExp(r'^/+'), '');
    if (_disposed || clean.isEmpty) return;
    final ref = '@$clean';
    final key = _draftContextKey();
    final current = _drafts[key] ?? '';
    final next = current.trim().isEmpty
        ? '$ref '
        : (current.endsWith(' ') || current.endsWith('\n') ? '$current$ref ' : '$current $ref ');
    await saveDraftForKey(key, next, expectedAuthGen: _authGen);
    _draftInjectVersion += 1;
    _showNotice('已引用 $ref 到对话草稿');
  }

  /// 将语音识别结果或 Share Intent 捕获内容追加至当前对话草稿，并同步刷新输入框
  Future<void> injectTextToDraft(String text, {String? notice}) async {
    final clean = text.trim();
    if (_disposed || clean.isEmpty) return;
    final key = _draftContextKey();
    final current = _drafts[key] ?? '';
    final next = current.trim().isEmpty
        ? clean
        : (current.endsWith('\n') ? '$current$clean' : '$current\n$clean');
    await saveDraftForKey(key, next, expectedAuthGen: _authGen);
    _draftInjectVersion += 1;
    if (notice != null && notice.trim().isNotEmpty) {
      _showNotice(notice.trim());
    } else {
      _safeNotify();
    }
  }

  void _restoreFromLocal() {
    _themeMode = store.themeMode;
    final savedRelay = store.relayUrl;
    if (savedRelay.isNotEmpty) _relayUrl = savedRelay;
    _token = store.token;
    _deviceId = store.getOrCreateDeviceId();
    _activeNodeId = store.lastNodeId;
    _projByNode.addAll(store.projByNode);
    _sessionByNode.addAll(store.sessionByNode);
    _drafts.addAll(store.drafts);
    _outbox.addAll(store.loadOutbox());

    // 恢复最近会话尾部缓存，确保弱网或冷启即时可见
    final tails = store.loadTailCache();
    tails.forEach((key, msgs) {
      final sep = key.indexOf(':');
      if (sep <= 0) return;
      final nId = key.substring(0, sep);
      final sId = key.substring(sep + 1);
      final th = _ensureThread(nId, sId);
      th.messages.addAll(msgs);
    });

    // 恢复未完成的派单气泡与会话关联（断网或进程重启仍显示状态与重试入口）
    for (final ob in _outbox) {
      if (ob.sessionId.isEmpty && ob.prompt.isNotEmpty) {
        _draftTurns.add(
          PaDraftTurn(
            cmdId: ob.cmdId,
            nodeId: ob.nodeId,
            cwd: ob.cwd,
            userMsg: PaChatMessage(
              id: ob.userMsgId.isNotEmpty ? ob.userMsgId : 'u_${ob.cmdId}',
              role: 'user',
              text: ob.prompt,
              cmdId: ob.cmdId,
              timestamp: ob.createdAt,
            ),
            navGen: _navGen,
            stage: ob.stage,
            error: ob.error,
          ),
        );
      } else if (ob.sessionId.isNotEmpty && ob.prompt.isNotEmpty) {
        _reconcileBoundOutboxIntoThread(ob);
      }
    }

    if (_token.isNotEmpty) {
      _isSyncing = true;
      unawaited(connect());
    }
  }

  Future<void> _archiveCurrentUnsent() async {
    if (_relayUrl.isEmpty) return;
    final cleanDrafts = <String, String>{};
    _drafts.forEach((k, v) {
      if (k.isNotEmpty && v.trim().isNotEmpty) {
        cleanDrafts[k] = v;
      }
    });
    final copyOutbox = _outbox
        .map((e) => PaOutboxItem.fromJson(e.toJson()))
        .toList();
    if (cleanDrafts.isEmpty && copyOutbox.isEmpty) return;

    final nodes = <String>{
      ..._fleet.nodes.map((n) => n.nodeId).where((id) => id.isNotEmpty),
      ..._projByNode.keys.where((id) => id.isNotEmpty),
      ..._sessionByNode.keys.where((id) => id.isNotEmpty),
      ...copyOutbox.map((o) => o.nodeId).where((id) => id.isNotEmpty),
    };
    for (final key in cleanDrafts.keys) {
      final sep = key.indexOf(':');
      if (sep > 0) nodes.add(key.substring(0, sep));
    }

    final existing = store.loadUnsentArchive();
    existing.add(
      PaUnsentArchiveEntry(
        relayUrl: _relayUrl,
        tokenFingerprint: tokenFingerprint(_token),
        nodeIds: nodes.toList(),
        drafts: cleanDrafts,
        outbox: copyOutbox,
        savedAt: DateTime.now().millisecondsSinceEpoch,
      ),
    );
    await store.saveUnsentArchive(existing);
  }

  void _recordStaleAuthCmdIds() {
    for (final id in _pendingCmds.keys) {
      if (id.isNotEmpty) _staleAuthCmdIds.add(id);
    }
    for (final ob in _outbox) {
      if (ob.cmdId.isNotEmpty) _staleAuthCmdIds.add(ob.cmdId);
    }
    while (_staleAuthCmdIds.length > 512) {
      _staleAuthCmdIds.remove(_staleAuthCmdIds.first);
    }
  }

  Future<void> _resetAccountState({
    required bool clearPersistedAccount,
    required bool archiveUnsent,
    String authError = '',
  }) {
    if (archiveUnsent) {
      // 同步将编辑框防抖中的最新草稿并入 _drafts，确保登出或 1008 吊销归档零丢失
      _draftFlushHandler?.call();
    }
    final pendingOps = <Future<void>>[];
    if (archiveUnsent) {
      pendingOps.add(_archiveCurrentUnsent());
    }
    _recordStaleAuthCmdIds();
    _authGen += 1;
    _navGen += 1;
    _pairGen += 1;
    _pairPollTimer?.cancel();
    _pairPollTimer = null;
    _pairPollInFlight = false;
    _noticeTimer?.cancel();
    _noticeTimer = null;
    _cancelAllStatusPolls(resetAttempts: true);
    _manualStatusChecks.clear();
    for (final p in _pendingCmds.values) {
      p.timer?.cancel();
    }
    _pendingCmds.clear();
    _pendingPair = null;
    _token = '';
    _activeNodeId = '';
    _manualOfflineNodeId = '';
    _permissionMode = 'default';
    _selectedModelKey = '';
    _searchQuery = '';
    _noticeText = '';
    _noticeIsError = false;
    _authError = authError;
    _isSyncing = false;
    _fleet = const PaFleetState();
    _projByNode.clear();
    _sessionByNode.clear();
    _drafts.clear();
    _outbox.clear();
    _draftTurns.clear();
    _threads.clear();
    _preBindBuffer.clear();
    _sessionsByNode.clear();
    _modelsByNode.clear();
    _syncedNodes.clear();
    _busyApprovalIds.clear();
    _resolvedApprovalAt.clear();
    _liveApprovals.clear();
    _diffReqGen += 1;
    _diffOverview = const PaDiffOverview(ok: true, cwd: '', branch: '', files: []);
    _diffPatches.clear();
    _selectedDiffPath = '';
    _diffStaged = false;
    _diffLoading = false;
    _filesReqGen += 1;
    _fileReadReqGen += 1;
    _filesOverview = const PaRemoteFilesOverview(ok: true, root: '', dirPath: '', nodes: []);
    _currentFilesDirPath = '';
    _filesLoading = false;
    _filesCacheByDir.clear();
    _fileContent = const PaRemoteFileReadState.empty();
    _selectedFilePath = '';
    _fileReadCache.clear();
    _issuedTicket = null;
    _devices = const [];
    _pendingPairs = const [];
    _loadingDevices = false;
    _checkedArchiveNodeIds.clear();
    _recoverableDrafts = {};
    _recoverableOutbox = [];
    _recoverableRelayUrl = '';
    _recoverableNodeIds = {};
    _streamSeqGuard.reset();
    if (clearPersistedAccount) {
      final drainBeforeClear = Future.wait([
        _pendingDraftWrite.catchError((_) {}),
        _pendingOutboxWrite.catchError((_) {}),
      ]);
      pendingOps.add(drainBeforeClear.then((_) => store.clearAccountData()));
    }
    if (pendingOps.isEmpty) return Future<void>.value();
    final op = Future.wait(pendingOps).then((_) {});
    _pendingAccountReset = _pendingAccountReset
        .catchError((_) {})
        .then((_) => op)
        .catchError((_) {});
    return op;
  }

  Future<void> _restoreSameTokenArchive() async {
    final fp = tokenFingerprint(_token);
    if (_relayUrl.isEmpty || fp.isEmpty) return;
    final myAuthGen = _authGen;
    final archive = store.loadUnsentArchive();
    final remaining = <PaUnsentArchiveEntry>[];
    final beforeOutboxLen = _outbox.length;
    final beforeDraftKeys = _drafts.keys.toSet();
    var changed = false;
    for (final entry in archive) {
      if (entry.relayUrl == _relayUrl && entry.tokenFingerprint == fp) {
        final overflow = _mergeRecoveredItems(
          entry.drafts,
          entry.outbox,
          maxOutboxCap: PaLocalStore.maxOutboxItems,
        );
        if (overflow.isNotEmpty) {
          remaining.add(
            PaUnsentArchiveEntry(
              relayUrl: entry.relayUrl,
              tokenFingerprint: entry.tokenFingerprint,
              nodeIds: entry.nodeIds,
              drafts: const {},
              outbox: overflow,
              savedAt: entry.savedAt,
            ),
          );
        }
        changed = true;
      } else {
        remaining.add(entry);
      }
    }
    if (!changed) return;
    final draftsOk = await _persistDrafts();
    final outboxOk = await _persistOutbox();
    if (_disposed || _authGen != myAuthGen) return;
    if (!draftsOk || !outboxOk) {
      if (_outbox.length > beforeOutboxLen) {
        final addedIds = _outbox.sublist(beforeOutboxLen).map((e) => e.cmdId).toSet();
        _outbox.removeRange(beforeOutboxLen, _outbox.length);
        _draftTurns.removeWhere((t) => addedIds.contains(t.cmdId));
      }
      _drafts.removeWhere((k, _) => !beforeDraftKeys.contains(k));
      return;
    }
    await store.saveUnsentArchive(remaining);
  }

  List<PaOutboxItem> _mergeRecoveredItems(
    Map<String, String> draftsToMerge,
    List<PaOutboxItem> outboxToMerge, {
    int? maxOutboxCap,
  }) {
    draftsToMerge.forEach((k, v) {
      if (!_drafts.containsKey(k) && v.trim().isNotEmpty) {
        _drafts[k] = v;
      }
    });
    final existingIds = _outbox.map((e) => e.cmdId).toSet();
    final overflow = <PaOutboxItem>[];
    for (final item in outboxToMerge) {
      if (existingIds.contains(item.cmdId)) continue;
      if (maxOutboxCap != null && _outbox.length >= maxOutboxCap) {
        overflow.add(PaOutboxItem.fromJson(item.toJson()));
        continue;
      }
      final copy = PaOutboxItem.fromJson(item.toJson());
      _outbox.add(copy);
      existingIds.add(copy.cmdId);
      if (copy.sessionId.isEmpty && copy.prompt.isNotEmpty) {
        _draftTurns.add(
          PaDraftTurn(
            cmdId: copy.cmdId,
            nodeId: copy.nodeId,
            cwd: copy.cwd,
            userMsg: PaChatMessage(
              id: copy.userMsgId.isNotEmpty ? copy.userMsgId : 'u_${copy.cmdId}',
              role: 'user',
              text: copy.prompt,
              cmdId: copy.cmdId,
              timestamp: copy.createdAt,
            ),
            navGen: _navGen,
            stage: copy.stage,
            error: copy.error,
          ),
        );
      } else if (copy.sessionId.isNotEmpty && copy.prompt.isNotEmpty) {
        _reconcileBoundOutboxIntoThread(copy);
      }
    }
    return overflow;
  }

  void _detectRecoverableArchiveForFleet() {
    if (_relayUrl.isEmpty || _fleet.nodes.isEmpty) return;
    final fleetNodeIds = _fleet.nodes.map((n) => n.nodeId).where((id) => id.isNotEmpty).toSet();
    final uncheckedNodes = fleetNodeIds.difference(_checkedArchiveNodeIds);
    if (uncheckedNodes.isEmpty) return;
    _checkedArchiveNodeIds.addAll(uncheckedNodes);

    final archive = store.loadUnsentArchive();
    final matchedDrafts = Map<String, String>.from(_recoverableDrafts);
    final matchedOutbox = List<PaOutboxItem>.from(_recoverableOutbox);
    final seenCmds = {
      ..._outbox.map((e) => e.cmdId),
      ...matchedOutbox.map((e) => e.cmdId),
    };
    var foundAny = false;

    for (final entry in archive) {
      if (entry.relayUrl != _relayUrl) continue;
      if (!entry.nodeIds.any(uncheckedNodes.contains)) continue;
      entry.drafts.forEach((k, v) {
        final sep = k.indexOf(':');
        final nodePrefix = sep > 0 ? k.substring(0, sep) : '';
        if (nodePrefix.isNotEmpty &&
            uncheckedNodes.contains(nodePrefix) &&
            !_drafts.containsKey(k) &&
            !matchedDrafts.containsKey(k)) {
          matchedDrafts[k] = v;
          foundAny = true;
        }
      });
      for (final ob in entry.outbox) {
        if (uncheckedNodes.contains(ob.nodeId) && !seenCmds.contains(ob.cmdId)) {
          matchedOutbox.add(PaOutboxItem.fromJson(ob.toJson()));
          seenCmds.add(ob.cmdId);
          foundAny = true;
        }
      }
    }

    if (foundAny || matchedDrafts.isNotEmpty || matchedOutbox.isNotEmpty) {
      _recoverableDrafts = matchedDrafts;
      _recoverableOutbox = matchedOutbox;
      _recoverableRelayUrl = _relayUrl;
      _recoverableNodeIds = {..._recoverableNodeIds, ...uncheckedNodes};
    }
  }

  Future<void> _consumeRecoverableFromArchive({Set<String> keepOutboxIds = const {}}) async {
    if (_recoverableRelayUrl.isEmpty || _recoverableNodeIds.isEmpty) return;
    final archive = store.loadUnsentArchive();
    final updated = <PaUnsentArchiveEntry>[];
    for (final entry in archive) {
      if (entry.relayUrl != _recoverableRelayUrl ||
          !entry.nodeIds.any(_recoverableNodeIds.contains)) {
        updated.add(entry);
        continue;
      }
      final leftDrafts = Map<String, String>.from(entry.drafts)
        ..removeWhere((k, _) {
          final sep = k.indexOf(':');
          final n = sep > 0 ? k.substring(0, sep) : '';
          return _recoverableNodeIds.contains(n);
        });
      final leftOutbox = entry.outbox
          .where((ob) => !_recoverableNodeIds.contains(ob.nodeId) || keepOutboxIds.contains(ob.cmdId))
          .toList();
      if (leftDrafts.isNotEmpty || leftOutbox.isNotEmpty) {
        final keptNodes = <String>{
          ...entry.nodeIds.where((n) => !_recoverableNodeIds.contains(n)),
          ...leftOutbox.map((o) => o.nodeId).where((n) => n.isNotEmpty),
        };
        updated.add(
          PaUnsentArchiveEntry(
            relayUrl: entry.relayUrl,
            tokenFingerprint: entry.tokenFingerprint,
            nodeIds: keptNodes.toList(),
            drafts: leftDrafts,
            outbox: leftOutbox,
            savedAt: entry.savedAt,
          ),
        );
      }
    }
    if (keepOutboxIds.isEmpty) {
      _recoverableDrafts = {};
      _recoverableOutbox = [];
      _recoverableRelayUrl = '';
      _recoverableNodeIds = {};
    }
    await store.saveUnsentArchive(updated);
  }

  Future<void> restoreRecoverableUnsent() async {
    if (!hasRecoverableUnsent || _disposed) return;
    final myAuthGen = _authGen;
    final beforeOutboxLen = _outbox.length;
    final beforeDraftKeys = _drafts.keys.toSet();
    final overflow = _mergeRecoveredItems(
      _recoverableDrafts,
      _recoverableOutbox,
      maxOutboxCap: PaLocalStore.maxOutboxItems,
    );
    final draftsOk = await _persistDrafts();
    final outboxOk = await _persistOutbox();
    if (_disposed || _authGen != myAuthGen) return;
    if (!draftsOk || !outboxOk) {
      if (_outbox.length > beforeOutboxLen) {
        final addedIds = _outbox.sublist(beforeOutboxLen).map((e) => e.cmdId).toSet();
        _outbox.removeRange(beforeOutboxLen, _outbox.length);
        _draftTurns.removeWhere((t) => addedIds.contains(t.cmdId));
      }
      _drafts.removeWhere((k, _) => !beforeDraftKeys.contains(k));
      _showNotice('恢复未发送内容失败，请检查本地存储后重试', isError: true);
      _safeNotify();
      return;
    }
    if (overflow.isEmpty) {
      await _consumeRecoverableFromArchive();
      if (_disposed || _authGen != myAuthGen) return;
      _showNotice('已恢复未发送内容');
    } else {
      await _consumeRecoverableFromArchive(
        keepOutboxIds: overflow.map((e) => e.cmdId).toSet(),
      );
      if (_disposed || _authGen != myAuthGen) return;
      _recoverableDrafts = {};
      _recoverableOutbox = overflow;
      _showNotice(
        '待发队列已达上限（${PaLocalStore.maxOutboxItems} 条），部分未发消息仍保留在待恢复列表',
        isError: true,
      );
    }
    _safeNotify();
  }

  Future<void> discardRecoverableUnsent() async {
    if (!hasRecoverableUnsent || _disposed) return;
    await _consumeRecoverableFromArchive();
    _safeNotify();
  }
}
