part of 'chat_screen.dart';

/// 侧边舰队抽屉（主题切换、加密通道状态、节点/项目/会话、待发与配对设备管理）
extension _ChatScreenDrawer on _ChatScreenState {
  Widget _buildDrawer(BuildContext context, PaController c, EquaxisPalette p) {
    final nodes = c.fleet.nodes;
    final projs = c.currentNode?.projects ?? const <PaNodeProject>[];
    final sessions = c.mergedSessions;

    return Drawer(
      child: SafeArea(
        child: ListView(
          padding: const EdgeInsets.all(12),
          children: [
            Row(
              children: [
                const EquaxisMark(size: 22),
                const SizedBox(width: 8),
                Expanded(
                  child: Text(
                    '多机舰队与会话',
                    style: TextStyle(fontWeight: FontWeight.w600, color: p.textStrong),
                  ),
                ),
                IconButton(
                  tooltip: '断开登录',
                  icon: const Icon(Icons.logout, size: 18),
                  onPressed: () {
                    _flushPendingDraftSync();
                    Navigator.pop(context);
                    unawaited(c.logout());
                  },
                ),
              ],
            ),
            const Divider(),
            Text('界面主题', style: TextStyle(fontSize: 11.5, color: p.textMuted)),
            const SizedBox(height: 6),
            Wrap(
              spacing: 6,
              children: EquaxisThemeMode.values.map((m) {
                return ChoiceChip(
                  label: Text(m.label),
                  selected: c.themeMode == m,
                  onSelected: (_) => c.setThemeMode(m),
                );
              }).toList(),
            ),
            const SizedBox(height: 10),
            Container(
              key: const Key('drawer_wss_status_card'),
              padding: const EdgeInsets.all(10),
              decoration: BoxDecoration(
                color: p.surface,
                borderRadius: BorderRadius.circular(kEquaxisCardRadius),
                border: Border.all(color: p.borderSubtle),
              ),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Row(
                    children: [
                      Icon(
                        Icons.lock_outline,
                        size: 15,
                        color: c.isConnectionRevoked
                            ? p.danger
                            : (c.connectionPhase == PaConnectionPhase.open ? p.ok : p.warn),
                      ),
                      const SizedBox(width: 6),
                      Expanded(
                        child: Text(
                          '加密 WSS 中继通道',
                          style: TextStyle(
                            fontSize: 12.5,
                            fontWeight: FontWeight.w600,
                            color: p.textStrong,
                          ),
                        ),
                      ),
                      _badge(
                        _phaseShortLabel(
                          c.connectionPhase,
                          syncing: c.isSyncing,
                          revoked: c.isConnectionRevoked,
                        ),
                        p,
                        color: c.isConnectionRevoked
                            ? p.danger
                            : (c.connectionPhase == PaConnectionPhase.open ? p.ok : p.warn),
                      ),
                    ],
                  ),
                  const SizedBox(height: 6),
                  Row(
                    children: [
                      Expanded(
                        child: Text(
                          c.isConnectionRevoked
                              ? '当前设备凭据已失效，请重新配对'
                              : '重连次数: ${c.reconnectAttemptCount}',
                          style: TextStyle(
                            fontSize: 11.5,
                            color: c.isConnectionRevoked ? p.danger : p.textMuted,
                            fontFeatures: const [FontFeature.tabularFigures()],
                          ),
                        ),
                      ),
                      if (c.isConnectionRevoked)
                        TextButton(
                          key: const Key('drawer_repair_btn'),
                          style: TextButton.styleFrom(
                            visualDensity: VisualDensity.compact,
                            padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 4),
                            minimumSize: Size.zero,
                          ),
                          onPressed: () {
                            _flushPendingDraftSync();
                            Navigator.pop(context);
                            unawaited(c.logout());
                          },
                          child: Text('重新配对', style: TextStyle(fontSize: 11.5, color: p.danger)),
                        )
                      else
                        TextButton(
                          key: const Key('drawer_reconnect_btn'),
                          style: TextButton.styleFrom(
                            visualDensity: VisualDensity.compact,
                            padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 4),
                            minimumSize: Size.zero,
                          ),
                          onPressed: () => unawaited(c.reconnectNow()),
                          child: const Text('立即重连', style: TextStyle(fontSize: 11.5)),
                        ),
                    ],
                  ),
                ],
              ),
            ),
            const SizedBox(height: 12),
            Text('在线设备 (${nodes.where((n) => n.online).length}/${nodes.length})',
                style: TextStyle(fontSize: 11.5, color: p.textMuted)),
            const SizedBox(height: 6),
            for (final n in nodes)
              ListTile(
                dense: true,
                selected: n.nodeId == c.activeNodeId,
                leading: Icon(
                  Icons.computer,
                  size: 18,
                  color: n.online ? p.ok : p.textMuted,
                ),
                title: Text(n.name, overflow: TextOverflow.ellipsis),
                subtitle: Text(
                  '${n.online ? '在线' : '离线'}${n.warmPool.ready ? ' · ⚡热' : ''}',
                  style: const TextStyle(fontSize: 11),
                ),
                onTap: () async {
                  _draftDebounce?.cancel();
                  await c.saveCurrentDraft(_promptCtrl.text);
                  await c.selectNode(n.nodeId);
                  if (!mounted) return;
                  _lastDraftKey = c.currentDraftContextKey;
                  _syncDraftBoxFromController();
                  if (context.mounted) Navigator.pop(context);
                },
              ),
            if (projs.isNotEmpty) ...[
              const SizedBox(height: 8),
              Builder(
                builder: (_) {
                  final cwdKey = normalizeWorkspacePathKey(c.currentCwd);
                  var matchedPath = projs.first.path;
                  for (final pr in projs) {
                    if (normalizeWorkspacePathKey(pr.path) == cwdKey) {
                      matchedPath = pr.path;
                      break;
                    }
                  }
                  return DropdownButtonFormField<String>(
                    key: ValueKey('${c.activeNodeId}:$cwdKey'),
                    initialValue: matchedPath,
                    decoration: const InputDecoration(labelText: '目标项目'),
                    items: projs
                        .map((pr) => DropdownMenuItem(value: pr.path, child: Text(pr.name, overflow: TextOverflow.ellipsis)))
                        .toList(),
                    onChanged: (val) async {
                      if (val != null) {
                        _draftDebounce?.cancel();
                        await c.saveCurrentDraft(_promptCtrl.text);
                        await c.selectProject(val);
                        if (!mounted) return;
                        _lastDraftKey = c.currentDraftContextKey;
                        _syncDraftBoxFromController();
                      }
                    },
                  );
                },
              ),
            ],
            const Divider(),
            TextField(
              controller: _searchCtrl,
              decoration: const InputDecoration(hintText: '搜索历史会话…'),
              onChanged: c.setSearchQuery,
            ),
            const SizedBox(height: 8),
            for (final s in sessions)
              ListTile(
                dense: true,
                selected: s.sessionId == c.activeSessionId,
                title: Text(s.title, maxLines: 1, overflow: TextOverflow.ellipsis),
                subtitle: Text('${_basename(s.cwd)} · ${s.status}', maxLines: 1),
                onTap: () async {
                  _draftDebounce?.cancel();
                  await c.saveCurrentDraft(_promptCtrl.text);
                  await c.selectSession(s);
                  if (!mounted) return;
                  _lastDraftKey = c.currentDraftContextKey;
                  _syncDraftBoxFromController();
                  if (context.mounted) Navigator.pop(context);
                },
              ),
            if (c.outbox.isNotEmpty) ...[
              const Divider(),
              Text(
                '本地待发队列 (${c.outbox.length}/${c.maxOutboxItems})',
                style: TextStyle(
                  fontSize: 11.5,
                  color: c.isOutboxFull ? p.danger : p.warn,
                ),
              ),
              for (final ob in c.outbox)
                ListTile(
                  dense: true,
                  title: Text(ob.prompt, maxLines: 1, overflow: TextOverflow.ellipsis),
                  subtitle: Text(
                    stageDisplayLabel(ob.stage),
                    maxLines: 1,
                    style: TextStyle(
                      fontSize: 11,
                      color: ob.stage == 'failed' ? p.danger : p.textMuted,
                    ),
                  ),
                  trailing: Row(
                    mainAxisSize: MainAxisSize.min,
                    children: [
                      if (ob.stage == 'failed' || ob.stage == 'unknown')
                        IconButton(
                          tooltip: '重试待发',
                          icon: const Icon(Icons.replay, size: 18),
                          onPressed: () => c.retryOutboxCommand(ob.cmdId),
                        ),
                      IconButton(
                        tooltip: '删除待办',
                        icon: const Icon(Icons.delete_outline, size: 18),
                        onPressed: () => c.dropOfflineItem(ob.cmdId, nodeId: ob.nodeId),
                      ),
                    ],
                  ),
                ),
            ],
            if (c.fleet.offlineQueue.isNotEmpty) ...[
              const Divider(),
              Text('离线待办队列 (${c.fleet.offlineQueue.length})',
                  style: TextStyle(fontSize: 11.5, color: p.warn)),
              for (final q in c.fleet.offlineQueue)
                ListTile(
                  dense: true,
                  title: Text(q.prompt, maxLines: 1, overflow: TextOverflow.ellipsis),
                  trailing: Row(
                    mainAxisSize: MainAxisSize.min,
                    children: [
                      IconButton(
                        tooltip: '执行待办',
                        icon: const Icon(Icons.play_arrow, size: 18),
                        onPressed: () => c.flushOfflineItem(q.id, nodeId: q.nodeId),
                      ),
                      IconButton(
                        tooltip: '删除待办',
                        icon: const Icon(Icons.delete_outline, size: 18),
                        onPressed: () => c.dropOfflineItem(q.id, nodeId: q.nodeId),
                      ),
                    ],
                  ),
                ),
            ],
            const Divider(),
            ExpansionTile(
              title: const Text('设备配对与授权管理', style: TextStyle(fontSize: 13)),
              onExpansionChanged: (open) {
                if (open) c.refreshDevices();
              },
              children: [
                Row(
                  children: [
                    Expanded(
                      child: FilledButton.tonal(
                        onPressed: c.generatePairCodeForOtherDevice,
                        child: const Text('生成 6 位配对码'),
                      ),
                    ),
                    const SizedBox(width: 6),
                    IconButton(
                      tooltip: '刷新设备列表',
                      icon: const Icon(Icons.refresh),
                      onPressed: c.refreshDevices,
                    ),
                  ],
                ),
                if (c.issuedTicket != null)
                  Padding(
                    padding: const EdgeInsets.symmetric(vertical: 8),
                    child: Text(
                      '6 位配对码: ${c.issuedTicket!.pairCode}',
                      style: TextStyle(fontSize: 18, fontWeight: FontWeight.w700, color: p.textStrong),
                    ),
                  ),
                for (final req in c.pendingPairs)
                  ListTile(
                    dense: true,
                    title: Text('${req.deviceName} · 核对码 ${req.verifyCode}'),
                    trailing: Row(
                      mainAxisSize: MainAxisSize.min,
                      children: [
                        TextButton(onPressed: () => c.approvePendingPair(req.pairId), child: const Text('批准')),
                        TextButton(onPressed: () => c.rejectPendingPair(req.pairId), child: const Text('拒绝')),
                      ],
                    ),
                  ),
                for (final dev in c.devices)
                  ListTile(
                    dense: true,
                    title: Text('${dev.name} (${dev.role})'),
                    subtitle: Text(dev.deviceId, style: const TextStyle(fontSize: 10.5)),
                    trailing: dev.revokedAt != null
                        ? Text('已撤销', style: TextStyle(color: p.danger, fontSize: 11))
                        : TextButton(
                            onPressed: () => c.revokeAuthorizedDevice(dev.deviceId),
                            child: Text('撤销', style: TextStyle(color: p.danger)),
                          ),
                  ),
              ],
            ),
          ],
        ),
      ),
    );
  }
}
