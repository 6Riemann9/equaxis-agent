part of 'pa_controller.dart';

/// 认证连接、设备配对、节点/项目/会话导航与模式切换
extension PaControllerAuthNav on PaController {
  Future<void> connect() async {
    if (_token.isEmpty || _relayUrl.isEmpty) return;
    _isSyncing = true;
    _safeNotify();
    await transport.connect(relayUrl: _relayUrl, token: _token);
  }

  /// 重置退避延迟并立即重连加密 WSS 通道（已吊销状态拒绝死循环重连）
  Future<void> reconnectNow() async {
    if (_disposed || !isAuthenticated || transport.currentStatus.revoked) return;
    if (_token.isEmpty || _relayUrl.isEmpty) return;
    _isSyncing = true;
    _safeNotify();
    await transport.reconnectNow();
  }

  Future<void> connectManual({required String relayUrl, required String token}) async {
    final cleanRelay = relayUrl.trim().isEmpty ? _relayUrl : relayUrl.trim();
    final cleanToken = token.trim();
    if (cleanToken.isEmpty) {
      _authError = '请输入有效的 PA Token';
      _safeNotify();
      return;
    }
    final normalizedRelay = PaLocalStore.normalizeRelayUrl(cleanRelay);
    if (normalizedRelay.isEmpty) {
      _authError = '请输入有效的 Relay 地址 (http/https)';
      _safeNotify();
      return;
    }
    final isSwitch = normalizedRelay != _relayUrl || cleanToken != _token;
    Future<void>? resetFuture;
    if (isSwitch) {
      resetFuture = _resetAccountState(
        clearPersistedAccount: true,
        archiveUnsent: _token.isNotEmpty,
      );
    }
    final myAuthGen = _authGen;
    if (resetFuture != null) {
      await resetFuture;
    }
    await _pendingAccountReset;
    if (_disposed || _authGen != myAuthGen) return;
    _authError = '';
    _relayUrl = normalizedRelay;
    _token = cleanToken;
    var savedCreds = false;
    try {
      final relayOk = await store.saveRelayUrl(_relayUrl);
      if (relayOk) {
        savedCreds = await store.saveToken(_token);
      }
    } catch (_) {
      savedCreds = false;
    }
    if (_disposed || _authGen != myAuthGen) return;
    if (!savedCreds) {
      _token = '';
      _authError = '本地凭据保存失败，请检查存储空间或权限后重试';
      _safeNotify();
      return;
    }
    await _restoreSameTokenArchive();
    if (_disposed || _authGen != myAuthGen) return;
    await connect();
  }

  Future<void> claimPairing({
    String? relayOverride,
    String? pairId,
    String? pairCode,
    String? deviceName,
  }) async {
    final targetRelay = DefaultPaTransportClient.normalizeRelayBase(
      (relayOverride != null && relayOverride.trim().isNotEmpty) ? relayOverride : _relayUrl,
    );
    if (targetRelay.isEmpty) {
      _authError = '请先填写 Relay 地址';
      _safeNotify();
      return;
    }
    _pairPollTimer?.cancel();
    _pairPollTimer = null;
    _pairPollInFlight = false;
    _pairGen += 1;
    final myPairGen = _pairGen;
    final myAuthGen = _authGen;
    _authError = '';
    try {
      final res = await transport.claimPair(
        relayUrl: targetRelay,
        deviceId: _deviceId,
        deviceName: (deviceName != null && deviceName.trim().isNotEmpty)
            ? deviceName.trim()
            : 'Android App',
        pairId: pairId,
        pairCode: pairCode,
      );
      if (_disposed || _pairGen != myPairGen || _authGen != myAuthGen) return;
      _relayUrl = targetRelay;
      await store.saveRelayUrl(_relayUrl);
      if (_disposed || _pairGen != myPairGen || _authGen != myAuthGen) return;
      _pendingPair = (
        pairId: res.pairId,
        verifyCode: res.verifyCode,
        relayUrl: targetRelay,
        statusText: '请在已授权电脑确认本次接入…',
      );
      _safeNotify();
      _startPairPoll(targetRelay, res.pairId, myPairGen);
    } catch (err) {
      if (_disposed || _pairGen != myPairGen || _authGen != myAuthGen) return;
      _pendingPair = null;
      _authError = err.toString().replaceFirst('Bad state: ', '');
      _safeNotify();
    }
  }

  void _startPairPoll(String targetRelay, String pairId, int pairGen) {
    _pairPollTimer?.cancel();
    _pairPollTimer = Timer.periodic(const Duration(milliseconds: 1500), (_) async {
      if (_disposed ||
          _pairPollInFlight ||
          _pairGen != pairGen ||
          _pendingPair == null ||
          _pendingPair!.pairId != pairId) {
        if (_disposed || _pairGen != pairGen || _pendingPair == null || _pendingPair!.pairId != pairId) {
          _pairPollTimer?.cancel();
        }
        return;
      }
      _pairPollInFlight = true;
      try {
        final st = await transport.readPairStatus(
          relayUrl: targetRelay,
          pairId: pairId,
          deviceId: _deviceId,
        );
        if (_disposed || _pairGen != pairGen || _pendingPair?.pairId != pairId) return;
        if (st.status == 'approved' && st.deviceToken != null && st.deviceToken!.isNotEmpty) {
          _pairPollTimer?.cancel();
          _pairPollTimer = null;
          await _pendingAccountReset;
          if (_disposed || _pairGen != pairGen || _pendingPair?.pairId != pairId) return;
          final hadToken = _token.isNotEmpty;
          final resetFuture = _resetAccountState(
            clearPersistedAccount: true,
            archiveUnsent: hadToken,
          );
          final myAuthGen = _authGen;
          final myPairGenAfterReset = _pairGen;
          await resetFuture;
          if (_disposed || _authGen != myAuthGen || _pairGen != myPairGenAfterReset) return;
          _relayUrl = targetRelay;
          _token = st.deviceToken!;
          _authError = '';
          var savedCreds = false;
          try {
            final relayOk = await store.saveRelayUrl(_relayUrl);
            if (relayOk) {
              savedCreds = await store.saveToken(_token);
            }
          } catch (_) {
            savedCreds = false;
          }
          if (_disposed || _authGen != myAuthGen || _pairGen != myPairGenAfterReset) return;
          if (!savedCreds) {
            _token = '';
            _authError = '本地凭据保存失败，请检查存储空间或权限后重试';
            _safeNotify();
            return;
          }
          _showNotice('配对成功，正在连接舰队');
          await connect();
        } else if (st.status == 'rejected' ||
            st.status == 'expired' ||
            st.status == 'consumed') {
          _pairPollTimer?.cancel();
          _pairPollTimer = null;
          _pendingPair = null;
          _authError = st.status == 'rejected'
              ? '电脑已拒绝本次配对请求'
              : st.status == 'consumed'
                  ? '配对票据已被使用，请重新生成'
                  : '配对码已过期，请重新生成';
          _safeNotify();
        }
      } catch (err) {
        if (_disposed || _pairGen != pairGen || _pendingPair?.pairId != pairId) return;
        final msg = err.toString();
        if (msg.contains('pair_not_found') ||
            msg.contains('claim_secret_required') ||
            msg.contains('invalid_claim_secret') ||
            msg.contains('device_mismatch')) {
          _pairPollTimer?.cancel();
          _pairPollTimer = null;
          _pendingPair = null;
          _authError = msg.contains('pair_not_found')
              ? '配对票据已失效，请重试'
              : '配对凭证校验失败，请重新生成配对码';
          _safeNotify();
        }
      } finally {
        _pairPollInFlight = false;
      }
    });
  }

  void cancelPendingPair() {
    _pairGen += 1;
    _pairPollTimer?.cancel();
    _pairPollTimer = null;
    _pairPollInFlight = false;
    _pendingPair = null;
    _safeNotify();
  }

  Future<void> logout() async {
    final resetFuture = _resetAccountState(
      clearPersistedAccount: true,
      archiveUnsent: true,
    );
    await Future.wait([transport.disconnect(), resetFuture]);
    _safeNotify();
  }

  Future<void> setThemeMode(EquaxisThemeMode mode) async {
    _themeMode = mode;
    await store.saveThemeMode(mode);
    _safeNotify();
  }

  void setAppForeground(bool visible) {
    transport.setForeground(visible);
    if (visible && isAuthenticated) {
      if (_activeNodeId.isNotEmpty) {
        _syncNode(_activeNodeId, forceResume: true);
      }
      if (transport.currentStatus.phase == PaConnectionPhase.open) {
        _reconcileOutbox();
      }
    }
  }

  Future<void> selectNode(String nodeId) async {
    final myAuthGen = _authGen;
    _navGen += 1;
    final myNavGen = _navGen;
    _activeNodeId = nodeId;
    PaNodeInfo? target;
    for (final n in _fleet.nodes) {
      if (n.nodeId == nodeId) target = n;
    }
    _manualOfflineNodeId = (target != null && !target.online) ? nodeId : '';
    _cancelPendingReadOnlyQueries();
    _clearDiffState(cwd: currentCwd);
    clearFileBrowserCache(notify: false);
    _permissionMode = 'default';
    _selectedModelKey = '';
    _safeNotify();
    await store.saveLastNodeId(nodeId);
    if (_disposed || _authGen != myAuthGen || _navGen != myNavGen) return;
    if (target?.online == true) _syncNode(nodeId, forceResume: true);
  }

  Future<void> selectProject(String cwd) async {
    if (_activeNodeId.isEmpty) return;
    final myAuthGen = _authGen;
    _navGen += 1;
    final myNavGen = _navGen;
    final nodeId = _activeNodeId;
    _projByNode[nodeId] = cwd;
    _sessionByNode.remove(nodeId);
    _sessionsByNode.remove(nodeId);
    _cancelPendingReadOnlyQueries();
    _clearDiffState(cwd: cwd);
    clearFileBrowserCache(notify: false);
    _permissionMode = 'default';
    _selectedModelKey = '';
    _safeNotify();
    await store.saveProjByNode(_projByNode);
    if (_disposed || _authGen != myAuthGen || _navGen != myNavGen) return;
    await store.saveSessionByNode(_sessionByNode);
    if (_disposed || _authGen != myAuthGen || _navGen != myNavGen) return;
    _sendCommand('prewarm', {'cwd': cwd});
    _syncNode(nodeId);
  }

  void startNewSession() {
    if (_activeNodeId.isEmpty) return;
    _navGen += 1;
    _sessionByNode.remove(_activeNodeId);
    _permissionMode = 'default';
    _selectedModelKey = '';
    unawaited(store.saveSessionByNode(_sessionByNode));
    _safeNotify();
  }

  Future<void> selectSession(PaSessionSummary session) async {
    if (_activeNodeId.isEmpty) return;
    final myAuthGen = _authGen;
    _navGen += 1;
    final myNavGen = _navGen;
    final nodeId = _activeNodeId;
    _sessionByNode[nodeId] = session.sessionId;
    final th = _ensureThread(nodeId, session.sessionId);
    th.sessionFile = session.sessionFile;
    th.cwd = session.cwd;
    th.loadingHistory = true;
    final prevCwd = _projByNode[nodeId] ?? '';
    if (session.cwd.isNotEmpty) {
      _projByNode[nodeId] = session.cwd;
    }
    _safeNotify();
    if (session.cwd.isNotEmpty && session.cwd != prevCwd) {
      await store.saveProjByNode(_projByNode);
      if (_disposed || _authGen != myAuthGen || _navGen != myNavGen) return;
    }
    await store.saveSessionByNode(_sessionByNode);
    if (_disposed || _authGen != myAuthGen || _navGen != myNavGen) return;
    _sendCommand(
      'get_session_history',
      {
        'sessionId': session.sessionId,
        if (session.sessionFile.isNotEmpty) 'sessionFile': session.sessionFile,
        'limit': 40,
      },
      sessionId: session.sessionId,
    );
  }

  void setSearchQuery(String query) {
    _searchQuery = query;
    _safeNotify();
  }

  void setPermissionMode(String nextMode) {
    final normalized = normalizePermissionMode(nextMode);
    final prev = _permissionMode;
    _permissionMode = normalized;
    if (activeSessionId.isNotEmpty) {
      _sendCommand(
        'set_mode',
        {'sessionId': activeSessionId, 'permissionMode': normalized},
        sessionId: activeSessionId,
        prevValue: prev,
      );
    }
    _safeNotify();
  }

  void setSelectedModel(String modelKey) {
    final prev = _selectedModelKey;
    _selectedModelKey = modelKey;
    if (activeSessionId.isNotEmpty && modelKey.contains('::')) {
      final idx = modelKey.indexOf('::');
      _sendCommand(
        'set_model',
        {
          'sessionId': activeSessionId,
          'provider': modelKey.substring(0, idx),
          'modelId': modelKey.substring(idx + 2),
        },
        sessionId: activeSessionId,
        prevValue: prev,
      );
    }
    _safeNotify();
  }

  void triggerPrewarm() {
    if (currentCwd.isEmpty) return;
    // 红线 #18：热池预热禁止使用 zen / bypass 高危模式，回退 default
    final safeMode = (_permissionMode == 'zen' || _permissionMode == 'bypass')
        ? 'default'
        : _permissionMode;
    final payload = <String, dynamic>{
      'cwd': currentCwd,
      if (safeMode.isNotEmpty) 'permissionMode': safeMode,
    };
    if (_selectedModelKey.contains('::')) {
      final idx = _selectedModelKey.indexOf('::');
      payload['model'] = {
        'provider': _selectedModelKey.substring(0, idx),
        'modelId': _selectedModelKey.substring(idx + 2),
      };
    }
    _sendCommand('prewarm', payload);
  }

  void abortActiveSession() {
    if (activeSessionId.isEmpty) return;
    _sendCommand('abort_session', {'sessionId': activeSessionId});
    _showNotice('已发送中止指令');
  }
}
