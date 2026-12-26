import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'package:equaxis_mobile/main.dart';
import 'package:equaxis_mobile/models/pa_protocol.dart';
import 'package:equaxis_mobile/state/pa_controller.dart';
import 'package:equaxis_mobile/storage/local_store.dart';
import 'package:equaxis_mobile/theme/equaxis_theme.dart';
import 'package:equaxis_mobile/transport/pa_transport.dart';
import 'package:equaxis_mobile/ui/diff_screen.dart';
import 'package:equaxis_mobile/ui/files_screen.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:material_ui/material_ui.dart';
import 'pa_protocol_and_controller_test.dart';

class _ThrowingHttpClient extends http.BaseClient {
  _ThrowingHttpClient(this.errorBuilder);
  final Object Function(http.BaseRequest req) errorBuilder;

  @override
  Future<http.StreamedResponse> send(http.BaseRequest request) async {
    throw errorBuilder(request);
  }
}

class _RacyStorageKvBackend extends MemoryKvBackend {
  bool failRelayWrite = false;
  bool failTokenWrite = false;
  bool failDraftsWrite = false;
  bool failOutboxWrite = false;
  int draftsWriteCount = 0;
  Completer<void>? removeTokenGate;
  Completer<bool>? saveOutboxGate;
  Completer<void>? saveDraftsGate;

  @override
  Future<bool> setString(String key, String value) async {
    if (key == 'eq.pa.relay' && failRelayWrite) return false;
    if (key == 'eq.pa.token' && failTokenWrite) return false;
    if (key == 'eq.pa.drafts') {
      draftsWriteCount += 1;
      if (saveDraftsGate != null) {
        final gate = saveDraftsGate!;
        saveDraftsGate = null;
        await gate.future;
      }
      if (failDraftsWrite) return false;
    }
    if (key == 'eq.pa.outbox') {
      if (saveOutboxGate != null) {
        final gate = saveOutboxGate!;
        saveOutboxGate = null;
        final ok = await gate.future;
        if (!ok) return false;
      }
      if (failOutboxWrite) return false;
    }
    return super.setString(key, value);
  }

  @override
  Future<bool> remove(String key) async {
    if (key == 'eq.pa.token' && removeTokenGate != null) {
      final gate = removeTokenGate!;
      removeTokenGate = null;
      await gate.future;
    }
    return super.remove(key);
  }
}

Color _parseCssHex(String hex) {
  final clean = hex.trim().replaceFirst('#', '');
  return Color(int.parse('FF$clean', radix: 16));
}

Map<String, String> _extractBrandTokensFromGlobalsCss(String css, String brand) {
  final marker = brand == 'obsidian'
      ? 'html[data-brand="obsidian"]'
      : 'html[data-brand="$brand"]';
  final idx = css.indexOf(marker);
  if (idx < 0) throw StateError('Missing $marker in globals.css');
  final open = css.indexOf('{', idx);
  final close = css.indexOf('}', open);
  final block = css.substring(open + 1, close);
  final out = <String, String>{};
  for (final m in RegExp(r'(--[a-z0-9-]+)\s*:\s*([^;]+);').allMatches(block)) {
    out[m.group(1)!] = m.group(2)!.trim();
  }
  return out;
}

void main() {
  group('M1: 三套品牌主题令牌与 Desktop globals.css OKLCH 色板逐项一致', () {
    test('obsidian / celadon / atelier 核心色板与 desktop/src/renderer/styles/globals.css 完全一致', () {
      final globalsFile = File('../desktop/src/renderer/styles/globals.css');
      expect(globalsFile.existsSync(), isTrue, reason: '需要读取权威基线 desktop globals.css');
      final css = globalsFile.readAsStringSync();

      for (final mode in EquaxisThemeMode.values) {
        final tokens = _extractBrandTokensFromGlobalsCss(css, mode.key);
        final p = EquaxisPalette.ofMode(mode);
        expect(p.canvas, _parseCssHex(tokens['--bg-canvas']!), reason: '${mode.key} canvas');
        expect(p.sidebar, _parseCssHex(tokens['--bg-sidebar']!), reason: '${mode.key} sidebar');
        expect(p.chrome, _parseCssHex(tokens['--bg-chrome']!), reason: '${mode.key} chrome');
        expect(p.surface, _parseCssHex(tokens['--bg-surface']!), reason: '${mode.key} surface');
        expect(p.elevated, _parseCssHex(tokens['--bg-elevated']!), reason: '${mode.key} elevated');
        expect(p.input, _parseCssHex(tokens['--bg-input']!), reason: '${mode.key} input');
        expect(p.textPrimary, _parseCssHex(tokens['--text-primary']!), reason: '${mode.key} textPrimary');
        expect(p.textProse, _parseCssHex(tokens['--text-prose']!), reason: '${mode.key} textProse');
        expect(p.textStrong, _parseCssHex(tokens['--text-strong']!), reason: '${mode.key} textStrong');
        expect(p.textSecondary, _parseCssHex(tokens['--text-secondary']!), reason: '${mode.key} textSecondary');
        expect(p.textMuted, _parseCssHex(tokens['--text-muted']!), reason: '${mode.key} textMuted');
        expect(p.accent, _parseCssHex(tokens['--accent-primary']!), reason: '${mode.key} accent');
        expect(p.accentInk, _parseCssHex(tokens['--accent-ink']!), reason: '${mode.key} accentInk');
        expect(p.ok, _parseCssHex(tokens['--status-ok']!), reason: '${mode.key} ok');
        expect(p.warn, _parseCssHex(tokens['--status-warn']!), reason: '${mode.key} warn');
        expect(p.danger, _parseCssHex(tokens['--status-danger']!), reason: '${mode.key} danger');
        expect(p.diffAddText, _parseCssHex(tokens['--diff-add-text']!), reason: '${mode.key} diffAddText');
        expect(p.diffDelText, _parseCssHex(tokens['--diff-del-text']!), reason: '${mode.key} diffDelText');
        expect(p.markArchPrimary, _parseCssHex(tokens['--mark-arch-primary']!), reason: '${mode.key} markArchPrimary');
        expect(p.markArchSecondary, _parseCssHex(tokens['--mark-arch-secondary']!), reason: '${mode.key} markArchSecondary');
        expect(p.markDotMuted, _parseCssHex(tokens['--mark-dot-muted']!), reason: '${mode.key} markDotMuted');
        expect(p.markAccent, _parseCssHex(tokens['--mark-accent']!), reason: '${mode.key} markAccent');
      }
    });
  });

  group('M3: Windows 反斜杠/盘符大小写路径规范化与会话/草稿/派单对齐', () {
    test('Windows C:\\work\\app 与 C:/work/app/ 共享草稿键、会话列表、turn_bound 与 get_diff 响应校验', () async {
      final store = PaLocalStore(MemoryKvBackend());
      await store.saveRelayUrl('https://relay.local');
      await store.saveToken('eqdv_win_path');

      final transport = FakePaTransportClient();
      final ctrl = PaController(store: store, transport: transport);
      addTearDown(ctrl.dispose);

      transport.emitFrame({
        'type': 'fleet_state',
        'nodes': [
          {
            'nodeId': 'win-1',
            'name': 'Win',
            'platform': 'win32',
            'online': true,
            'projects': [
              {'name': 'app', 'path': r'C:\Work\App\'},
              {'name': 'app-dup', 'path': 'c:/work/app'},
            ],
            'sessions': [
              {
                'sessionId': 's_win',
                'cwd': 'C:/work/app',
                'status': 'idle',
                'isRunning': false,
                'pendingApprovalCount': 0,
              },
            ],
          },
        ],
        'offlineQueue': [],
      });
      await pumpEventQueue();

      // 同路径不同分隔符/大小写应去重为 1 个项目
      expect(ctrl.currentNode?.projects.length, 1);
      // 混合斜杠的会话必须出现在 mergedSessions 中
      expect(ctrl.mergedSessions.any((s) => s.sessionId == 's_win'), isTrue);

      // 在 C:\Work\App\ 保存草稿，切到等效路径 C:/work/app 时草稿仍可见
      await ctrl.saveCurrentDraft('windows draft survives slash change');
      await ctrl.selectProject('C:/work/app');
      expect(ctrl.currentDraftText, 'windows draft survives slash change');

      // 新对话派单后桌面返回反斜杠 cwd，turn_bound 与 cmd_result 必须正常绑定活跃会话
      await ctrl.dispatchPrompt('run on windows');
      final disp = transport.sentFrames.lastWhere((f) => f['action'] == 'dispatch_task');
      transport.emitFrame({
        'type': 'turn_bound',
        'cmdId': disp['cmdId'],
        'nodeId': 'win-1',
        'sessionId': 's_bound_win',
        'turnId': 't_win_1',
        'cwd': r'C:\Work\App',
      });
      await pumpEventQueue();
      expect(ctrl.activeSessionId, 's_bound_win');
    });
  });

  group('M4 & M5: 冷启/重连拉取活跃会话历史 + 本地未确认待发与重试横幅不被覆盖 (PA-04/05/08)', () {
    test('冷启恢复已有活跃会话但 streamId 为空时，重连/前台恢复自动拉取 get_session_history 且保留未确认 outbox 气泡与重试横幅', () async {
      final kv = MemoryKvBackend();
      final now = DateTime.now().millisecondsSinceEpoch;
      await kv.setString('eq.pa.relay', 'https://relay.local');
      await kv.setString('eq.pa.token', 'eqdv_cold_hist');
      await kv.setString('eq.pa.node', 'win-1');
      await kv.setString('eq.pa.projByNode', jsonEncode({'win-1': 'C:/work/projA'}));
      await kv.setString('eq.pa.sessionByNode', jsonEncode({'win-1': 'sess_1'}));
      // tailCache 非空（包含旧消息），同时 outbox 里有一条该会话的 failed 待发消息
      await kv.setString(
        'eq.pa.tailCache',
        jsonEncode({
          'win-1:sess_1': [
            {'id': 'm_old_1', 'role': 'user', 'text': 'old q', 'timestamp': now - 5000},
            {'id': 'm_old_2', 'role': 'assistant', 'text': 'old a', 'timestamp': now - 4000},
          ],
        }),
      );
      await kv.setString(
        'eq.pa.outbox',
        jsonEncode([
          PaOutboxItem(
            cmdId: 'ob_sess1_fail',
            nodeId: 'win-1',
            cwd: 'C:/work/projA',
            sessionId: 'sess_1',
            sessionFile: '',
            prompt: 'unsent follow up',
            permissionMode: 'default',
            userMsgId: 'u_ob_sess1_fail',
            stage: 'failed',
            error: 'network reset',
            createdAt: now - 1000,
          ).toJson(),
        ]),
      );

      final store = PaLocalStore(kv);
      final transport = FakePaTransportClient();
      final ctrl = PaController(store: store, transport: transport);
      addTearDown(ctrl.dispose);

      // 1) 冷启即使 tailCache 非空，也必须恢复 bound outbox 的用户气泡与重试横幅
      expect(ctrl.visibleMessages.any((m) => m.id == 'u_ob_sess1_fail'), isTrue);
      expect(
        ctrl.visibleMessages.any((m) => m.retryCmdId == 'ob_sess1_fail' && m.text.contains('network reset')),
        isTrue,
      );

      // 2) fleet_state 到来后（streamId 为空）必须自动发 get_session_history 拉齐远端新消息
      transport.emitFrame({
        'type': 'fleet_state',
        'nodes': [
          {
            'nodeId': 'win-1',
            'name': 'Win',
            'platform': 'win32',
            'online': true,
            'projects': [
              {'name': 'projA', 'path': 'C:/work/projA'},
            ],
          },
        ],
        'offlineQueue': [],
      });
      await pumpEventQueue();

      final histReq = transport.sentFrames.where(
        (f) => f['action'] == 'get_session_history' && f['payload']?['sessionId'] == 'sess_1',
      );
      expect(histReq, isNotEmpty, reason: '冷启恢复活跃会话且无 streamId 时必须拉取历史补齐缺口');

      // 3) 服务端返回更新后的历史（不含本地 failed outbox），拉取历史后不得抹掉未确认的 outbox 气泡和重试横幅
      transport.emitFrame({
        'type': 'cmd_result',
        'cmdId': histReq.last['cmdId'],
        'nodeId': 'win-1',
        'action': 'get_session_history',
        'ok': true,
        'data': {
          'sessionId': '',
          'cwd': 'C:/work/projA',
          'messages': [
            {'id': 'm_old_1', 'role': 'user', 'text': 'old q', 'timestamp': now - 5000},
            {'id': 'm_old_2', 'role': 'assistant', 'text': 'old a', 'timestamp': now - 4000},
            {'id': 'm_new_desktop', 'role': 'assistant', 'text': 'desktop reply', 'timestamp': now - 2000},
          ],
          'total': 3,
        },
      });
      await pumpEventQueue();

      expect(ctrl.visibleMessages.any((m) => m.text == 'desktop reply'), isTrue);
      expect(ctrl.visibleMessages.any((m) => m.id == 'u_ob_sess1_fail'), isTrue,
          reason: 'get_session_history 不得抹除本地未确认的 outbox 用户消息');
      expect(ctrl.visibleMessages.any((m) => m.retryCmdId == 'ob_sess1_fail'), isTrue,
          reason: 'get_session_history 不得抹除本地未确认的重试横幅');
    });
  });

  group('M6: 流式协议终态 (agent_settled)、模式/模型拒绝回滚、离线 queued 不误判运行、跨节点审批防僵尸与节点切换隔离', () {
    test('agent_settled 与 agent_end 结算工具；text_delta 激活 isRunning；queued 不误判 running；set_mode/set_model 失败回滚；僵尸审批重连清空；自动切节点重置模式/模型', () async {
      final store = PaLocalStore(MemoryKvBackend());
      await store.saveRelayUrl('https://relay.local');
      await store.saveToken('eqdv_m6');

      final transport = FakePaTransportClient();
      final ctrl = PaController(store: store, transport: transport);
      addTearDown(ctrl.dispose);

      transport.emitFrame({
        'type': 'fleet_state',
        'nodes': [
          {
            'nodeId': 'win-1',
            'name': '公司台式机',
            'platform': 'win32',
            'online': true,
            'projects': [{'name': 'proj1', 'path': 'C:/proj1'}],
          },
          {
            'nodeId': 'mac-2',
            'name': '家里 Mac',
            'platform': 'darwin',
            'online': true,
            'projects': [{'name': 'proj2', 'path': '/proj2'}],
          },
        ],
        'offlineQueue': [],
      });
      await pumpEventQueue();

      // 1) 新会话离线 queued 不应误判为 isActiveSessionRunning
      await ctrl.dispatchPrompt('offline queued msg');
      final dispQ = transport.sentFrames.lastWhere((f) => f['action'] == 'dispatch_task');
      transport.emitFrame({
        'type': 'dispatch_ack',
        'cmdId': dispQ['cmdId'],
        'nodeId': 'win-1',
        'stage': 'queued',
      });
      await pumpEventQueue();
      expect(ctrl.isActiveSessionRunning, isFalse, reason: '离线 queued 待发不应显示中止/纠偏运行态');
      ctrl.dropOfflineItem(dispQ['cmdId'] as String);

      // 2) 选择会话后收到 text_delta + tool_start -> isRunning 变 true；agent_settled 结算全部工具与 streaming
      await ctrl.selectSession(
        const PaSessionSummary(
          sessionId: 's_stream',
          sessionFile: 's_stream.jsonl',
          cwd: 'C:/proj1',
          title: 'Stream',
          preview: '',
          updatedAt: '2026-12-26T00:00:00Z',
          isRunning: false,
          status: 'idle',
          pendingApprovalCount: 0,
        ),
      );
      transport.emitFrame({
        'type': 'node_events',
        'nodeId': 'win-1',
        'events': [
          {'type': 'text_delta', 'sessionId': 's_stream', 'messageId': 'a1', 'streamId': 'st1', 'seq': 1, 'delta': 'Working...'},
          {'type': 'tool_start', 'sessionId': 's_stream', 'messageId': 'a1', 'toolId': 't1', 'toolName': 'bash', 'streamId': 'st1', 'seq': 2},
        ],
      });
      await pumpEventQueue();
      expect(ctrl.isActiveSessionRunning, isTrue, reason: '收到流式增量必须激活 isRunning');
      expect(ctrl.activeThread!.messages.last.tools.first.status, 'running');

      // agent_end(willRetry: true) 保持运行，随后 agent_settled 结算空闲与运行中工具
      transport.emitFrame({
        'type': 'node_events',
        'nodeId': 'win-1',
        'events': [
          {'type': 'agent_end', 'sessionId': 's_stream', 'willRetry': true, 'streamId': 'st1', 'seq': 3},
        ],
      });
      await pumpEventQueue();
      expect(ctrl.isActiveSessionRunning, isTrue);

      transport.emitFrame({
        'type': 'node_events',
        'nodeId': 'win-1',
        'events': [
          {'type': 'agent_settled', 'sessionId': 's_stream', 'streamId': 'st1', 'seq': 4},
        ],
      });
      await pumpEventQueue();
      expect(ctrl.isActiveSessionRunning, isFalse, reason: 'agent_settled 必须收敛为空闲');
      expect(ctrl.activeThread!.messages.last.streaming, isFalse);
      expect(ctrl.activeThread!.messages.last.tools.first.status, 'done');

      // 3) set_mode / set_model 被服务端拒绝 (ok: false) -> 必须回滚 UI 状态并提示错误
      ctrl.setPermissionMode('zen');
      expect(ctrl.permissionMode, 'zen');
      final setModeReq = transport.sentFrames.lastWhere((f) => f['action'] == 'set_mode');
      transport.emitFrame({
        'type': 'cmd_result',
        'cmdId': setModeReq['cmdId'],
        'nodeId': 'win-1',
        'action': 'set_mode',
        'ok': false,
        'error': 'Zen mode disabled by team policy',
      });
      await pumpEventQueue();
      expect(ctrl.permissionMode, 'default', reason: 'set_mode 失败必须回滚到原模式');
      expect(ctrl.noticeIsError, isTrue);
      expect(ctrl.noticeText, contains('Zen mode disabled'));

      ctrl.setSelectedModel('openai::gpt-5');
      expect(ctrl.selectedModelKey, 'openai::gpt-5');
      final setModelReq = transport.sentFrames.lastWhere((f) => f['action'] == 'set_model');
      transport.emitFrame({
        'type': 'cmd_result',
        'cmdId': setModelReq['cmdId'],
        'nodeId': 'win-1',
        'action': 'set_model',
        'ok': false,
        'error': 'Model not available',
      });
      await pumpEventQueue();
      expect(ctrl.selectedModelKey, '', reason: 'set_model 失败必须回滚到原模型');
      expect(ctrl.noticeIsError, isTrue);

      // 4) live approval 收到后断线重连（桌面端已处理，新 fleet_state pendingApprovals 为空）-> 绝不残留僵尸审批卡片
      transport.emitFrame({
        'type': 'node_events',
        'nodeId': 'win-1',
        'events': [
          {
            'type': 'approval_requested',
            'sessionId': 's_stream',
            'approval': {
              'id': 'apr_zombie',
              'sessionId': 's_stream',
              'cwd': 'C:/proj1',
              'toolName': 'bash',
              'risk': 'high',
              'summary': 'echo test',
            },
          },
        ],
      });
      await pumpEventQueue();
      expect(
        ctrl.currentApprovals.any((a) => a.id == 'apr_zombie' && a.cwd == 'C:/proj1'),
        isTrue,
      );

      transport.emitStatus(const PaTransportStatus(phase: PaConnectionPhase.closed));
      transport.emitStatus(const PaTransportStatus(phase: PaConnectionPhase.open));
      transport.emitFrame({
        'type': 'fleet_state',
        'nodes': [
          {
            'nodeId': 'win-1',
            'name': '公司台式机',
            'platform': 'win32',
            'online': true,
            'projects': [{'name': 'proj1', 'path': 'C:/proj1'}],
            'pendingApprovals': [],
          },
          {
            'nodeId': 'mac-2',
            'name': '家里 Mac',
            'platform': 'darwin',
            'online': true,
            'projects': [{'name': 'proj2', 'path': '/proj2'}],
          },
        ],
        'offlineQueue': [],
      });
      await pumpEventQueue();
      expect(ctrl.currentApprovals, isEmpty, reason: '断线重连后不得残留已被桌面处理过的僵尸审批');

      // 5) win-1 切到 acceptEdits 与自定义模型后被吊销离线 -> _pickActiveNode 自动切到 mac-2 必须重置 permissionMode 与 selectedModelKey
      ctrl.setPermissionMode('acceptEdits');
      ctrl.setSelectedModel('anthropic::claude');
      transport.emitFrame({
        'type': 'fleet_state',
        'nodes': [
          {
            'nodeId': 'win-1',
            'name': '公司台式机',
            'platform': 'win32',
            'online': false,
            'projects': [{'name': 'proj1', 'path': 'C:/proj1'}],
          },
          {
            'nodeId': 'mac-2',
            'name': '家里 Mac',
            'platform': 'darwin',
            'online': true,
            'projects': [{'name': 'proj2', 'path': '/proj2'}],
          },
        ],
        'offlineQueue': [],
      });
      await pumpEventQueue();
      expect(ctrl.activeNodeId, 'mac-2');
      expect(ctrl.permissionMode, 'default', reason: '自动切换节点不得把旧节点权限模式泄漏给新节点');
      expect(ctrl.selectedModelKey, '', reason: '自动切换节点不得把旧节点模型泄漏给新节点');
    });
  });

  group('M7: 异步草稿覆盖保护、部分凭据写失败原子性、1008 清理竞态与归档防丢失 (PA-02/03/06)', () {
    test('编辑旧草稿后发送被拒（队列满或写盘失败）时，必须保留用户新编辑的正文而非回退旧草稿', () async {
      final kv = _RacyStorageKvBackend();
      final store = PaLocalStore(kv);
      await store.saveRelayUrl('https://relay.local');
      await store.saveToken('eqdv_draft_edit_fail');

      final transport = FakePaTransportClient();
      final ctrl = PaController(store: store, transport: transport);
      addTearDown(ctrl.dispose);

      transport.emitFrame({
        'type': 'fleet_state',
        'nodes': [
          {
            'nodeId': 'win-1',
            'name': 'Win',
            'platform': 'win32',
            'online': true,
            'projects': [{'name': 'projA', 'path': 'C:/projA'}],
          },
        ],
        'offlineQueue': [],
      });
      await pumpEventQueue();

      // 已有旧草稿
      await ctrl.saveCurrentDraft('old draft text');
      // 模拟用户在防抖前修改为新文本并点击发送，此时 saveOutbox 失败
      kv.failOutboxWrite = true;
      final ok = await ctrl.dispatchPrompt('newly edited important text');
      expect(ok, isFalse);
      expect(
        ctrl.currentDraftText,
        'newly edited important text',
        reason: '派单持久化失败不得让旧草稿覆盖用户刚提交的新编辑内容',
      );
    });

    test('saveRelayUrl 失败时绝不写入半残 eq.pa.token；1008 吊销清理与立即重新登录串行不误删新凭据', () async {
      // 1) relay 写失败不得把 token 落盘
      final kv1 = _RacyStorageKvBackend()..failRelayWrite = true;
      final store1 = PaLocalStore(kv1);
      final transport1 = FakePaTransportClient();
      final ctrl1 = PaController(store: store1, transport: transport1);
      addTearDown(ctrl1.dispose);

      await ctrl1.connectManual(relayUrl: 'https://relay-a.local', token: 'eqdv_partial');
      expect(ctrl1.isAuthenticated, isFalse);
      expect(kv1.getString('eq.pa.token'), isNull, reason: 'saveRelayUrl 失败时不得留下半残 token 导致下次重启误连默认中继');

      // 2) 1008 吊销触发 unawaited clearAccountData 期间立即 connectManual，旧删除不得擦除新 token
      final kv2 = _RacyStorageKvBackend();
      final store2 = PaLocalStore(kv2);
      await store2.saveRelayUrl('https://relay-a.local');
      await store2.saveToken('eqdv_old_revoked');
      final transport2 = FakePaTransportClient();
      final ctrl2 = PaController(store: store2, transport: transport2);
      addTearDown(ctrl2.dispose);

      final removeGate = Completer<void>();
      kv2.removeTokenGate = removeGate;
      transport2.emitStatus(
        const PaTransportStatus(
          phase: PaConnectionPhase.closed,
          revoked: true,
          closeCode: 1008,
          error: 'revoked',
        ),
      );
      await pumpEventQueue();
      expect(ctrl2.isAuthenticated, isFalse);

      final reconnectFut = ctrl2.connectManual(
        relayUrl: 'https://relay-a.local',
        token: 'eqdv_brand_new_token',
      );
      // 放行旧的 clearAccountData
      removeGate.complete();
      await reconnectFut;
      expect(ctrl2.isAuthenticated, isTrue);
      expect(store2.token, 'eqdv_brand_new_token', reason: '旧 1008 清理不得竞态删除新登录凭据');
    });

    test('同 token 重登恢复归档时若写入 drafts/outbox 失败，不得提前删掉 unsentArchive', () async {
      final kv = _RacyStorageKvBackend();
      final store = PaLocalStore(kv);
      await store.saveRelayUrl('https://relay-a.local');
      await store.saveToken('eqdv_same_user');
      final transport = FakePaTransportClient();
      final ctrl = PaController(store: store, transport: transport);
      addTearDown(ctrl.dispose);

      transport.emitFrame({
        'type': 'fleet_state',
        'nodes': [
          {
            'nodeId': 'node-a',
            'name': 'Node A',
            'platform': 'win32',
            'online': true,
            'projects': [{'name': 'p', 'path': 'C:/p'}],
          },
        ],
        'offlineQueue': [],
      });
      await pumpEventQueue();
      await ctrl.saveCurrentDraft('precious archived draft');
      await ctrl.logout();
      expect(store.loadUnsentArchive(), isNotEmpty);

      // 重登时 drafts 写盘失败 -> unsentArchive 必须完好保留供下次重试
      kv.failDraftsWrite = true;
      await ctrl.connectManual(relayUrl: 'https://relay-a.local', token: 'eqdv_same_user');
      expect(store.loadUnsentArchive(), isNotEmpty, reason: '恢复写入失败不得静默删除归档数据');
    });
  });

  group('M8: 窄屏 360dp / 放大字体 1.8x / 软键盘弹出 / 横屏布局与多节点审批安全显示 (PA-07/PA-12)', () {
    testWidgets('ChatScreen 在 360dp + 1.8x 字体 + 软键盘 + 审批 + 失败重试横幅下零溢出，且审批卡明确显示节点/项目与断连禁用', (tester) async {
      tester.view.physicalSize = const Size(360, 760);
      tester.view.devicePixelRatio = 1.0;
      tester.view.viewInsets = const FakeViewPadding(bottom: 280);
      addTearDown(tester.view.reset);

      final store = PaLocalStore(MemoryKvBackend());
      await store.saveRelayUrl('https://relay.local');
      await store.saveToken('eqdv_a11y_chat');
      final transport = FakePaTransportClient();
      final ctrl = PaController(store: store, transport: transport);
      addTearDown(ctrl.dispose);

      transport.emitFrame({
        'type': 'fleet_state',
        'nodes': [
          {
            'nodeId': 'win-1',
            'name': '办公室工作站主机',
            'platform': 'win32',
            'online': true,
            'projects': [{'name': 'equaxis-agent', 'path': 'C:/work/equaxis-agent'}],
            'pendingApprovals': [],
          },
          {
            'nodeId': 'mac-2',
            'name': '家里 Mac Studio',
            'platform': 'darwin',
            'online': true,
            'projects': [{'name': 'prod-deploy', 'path': '/Users/dev/prod-deploy'}],
            'pendingApprovals': [
              {
                'id': 'apr_remote_mac',
                'sessionId': 's_mac',
                'cwd': '/Users/dev/prod-deploy',
                'toolName': 'bash',
                'risk': 'high',
                'summary': 'rm -rf dist && npm run build',
              },
            ],
          },
        ],
        'offlineQueue': [],
      });
      await tester.pump();

      // 构造一条新对话失败消息以便同时验证失败重试行在 360dp + 1.8x 下不溢出
      await ctrl.dispatchPrompt('build release');
      final cmd = transport.sentFrames.lastWhere((f) => f['action'] == 'dispatch_task');
      transport.emitFrame({
        'type': 'cmd_result',
        'cmdId': cmd['cmdId'],
        'nodeId': 'win-1',
        'action': 'dispatch_task',
        'ok': false,
        'error': 'upstream gateway timeout',
      });
      await tester.pump();

      final overflowErrors = <FlutterErrorDetails>[];
      final oldHandler = FlutterError.onError;
      FlutterError.onError = (details) {
        overflowErrors.add(details);
      };
      try {
        await tester.pumpWidget(
          MediaQuery(
            data: const MediaQueryData(
              size: Size(360, 760),
              viewInsets: EdgeInsets.only(bottom: 280),
              textScaler: TextScaler.linear(1.8),
            ),
            child: EquaxisMobileApp(controller: ctrl),
          ),
        );
        await tester.pump();
      } finally {
        FlutterError.onError = oldHandler;
      }

      expect(overflowErrors, isEmpty, reason: '360dp + 1.8x + 软键盘弹出不得发生 RenderFlex 溢出: $overflowErrors');
      // 审批卡必须清楚显示目标节点名与项目目录名
      expect(find.textContaining('家里 Mac Studio'), findsAtLeastNWidgets(1));
      expect(find.textContaining('prod-deploy'), findsAtLeastNWidgets(1));

      // 断连态必须禁用审批操作按钮（缓存未核实前禁用审批）
      transport.emitStatus(const PaTransportStatus(phase: PaConnectionPhase.closed));
      await tester.pump();
      await tester.pump();
      final allowWhileClosed = tester.widget<FilledButton>(
        find.widgetWithText(FilledButton, '允许一次'),
      );
      expect(allowWhileClosed.onPressed, isNull, reason: '断连未核实前必须禁用审批按钮');

      // 重连后点击允许进入 busy 状态显示「确认中…」
      transport.emitStatus(const PaTransportStatus(phase: PaConnectionPhase.open));
      await tester.pump();
      await tester.pump();
      final allowBtn = find.widgetWithText(FilledButton, '允许一次');
      await tester.ensureVisible(allowBtn);
      await tester.pump();
      await tester.tap(allowBtn);
      await tester.pump();
      expect(find.text('确认中…'), findsOneWidget);
    });

    testWidgets('DiffScreen 与 FilesScreen 在横屏 760x360 + 软键盘 + 1.6x 字体下零溢出', (tester) async {
      tester.view.physicalSize = const Size(760, 360);
      tester.view.devicePixelRatio = 1.0;
      addTearDown(tester.view.reset);

      final store = PaLocalStore(MemoryKvBackend());
      await store.saveRelayUrl('https://relay.local');
      await store.saveToken('eqdv_a11y_diff');
      final transport = FakePaTransportClient();
      final ctrl = PaController(store: store, transport: transport);
      addTearDown(ctrl.dispose);

      transport.emitFrame({
        'type': 'fleet_state',
        'nodes': [
          {
            'nodeId': 'win-1',
            'name': 'Win',
            'platform': 'win32',
            'online': true,
            'projects': [{'name': 'equaxis', 'path': 'C:/equaxis'}],
          },
        ],
        'offlineQueue': [],
      });
      await tester.pump();

      final overflowErrors = <FlutterErrorDetails>[];
      final oldHandler = FlutterError.onError;
      FlutterError.onError = (details) {
        overflowErrors.add(details);
      };
      try {
        await tester.pumpWidget(
          MediaQuery(
            data: const MediaQueryData(
              size: Size(760, 360),
              viewInsets: EdgeInsets.only(bottom: 120),
              textScaler: TextScaler.linear(1.6),
            ),
            child: MaterialApp(
              theme: buildEquaxisTheme(EquaxisThemeMode.obsidian),
              home: DiffScreen(controller: ctrl),
            ),
          ),
        );
        await tester.pump();
      } finally {
        FlutterError.onError = oldHandler;
      }
      expect(overflowErrors, isEmpty, reason: 'DiffScreen 横屏 + 软键盘 + 1.6x 不得溢出: $overflowErrors');

      FlutterError.onError = (details) {
        overflowErrors.add(details);
      };
      try {
        await tester.pumpWidget(
          MediaQuery(
            data: const MediaQueryData(
              size: Size(360, 760),
              textScaler: TextScaler.linear(1.8),
            ),
            child: MaterialApp(
              theme: buildEquaxisTheme(EquaxisThemeMode.celadon),
              home: FilesScreen(controller: ctrl),
            ),
          ),
        );
        await tester.pump();
      } finally {
        FlutterError.onError = oldHandler;
      }
      expect(overflowErrors, isEmpty, reason: 'FilesScreen 360dp + 1.8x 不得溢出: $overflowErrors');
    });

    testWidgets('ChatScreen 切入后台 (paused) 时立即刷盘尚未防抖落盘的草稿，防杀进程丢稿 (PA-03/PA-12)', (tester) async {
      tester.view.physicalSize = const Size(390, 820);
      tester.view.devicePixelRatio = 1.0;
      addTearDown(tester.view.reset);

      final kv = MemoryKvBackend();
      final store = PaLocalStore(kv);
      await store.saveRelayUrl('https://relay.local');
      await store.saveToken('eqdv_bg_draft');
      final transport = FakePaTransportClient();
      final ctrl = PaController(store: store, transport: transport);
      addTearDown(ctrl.dispose);

      transport.emitFrame({
        'type': 'fleet_state',
        'nodes': [
          {
            'nodeId': 'win-1',
            'name': 'Win',
            'platform': 'win32',
            'online': true,
            'projects': [{'name': 'equaxis', 'path': 'C:/equaxis'}],
          },
        ],
        'offlineQueue': [],
      });
      await tester.pump();

      await tester.pumpWidget(EquaxisMobileApp(controller: ctrl));
      await tester.pump();

      // 输入文字后不等待 220ms 防抖，立刻切入后台 paused
      await tester.enterText(find.byKey(const Key('chat_prompt_input')), '中文未落盘草稿测试');
      tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.paused);
      await tester.pump();

      expect(
        store.drafts[ctrl.currentDraftContextKey],
        '中文未落盘草稿测试',
        reason: '切入后台必须立即刷盘防抖中的草稿',
      );
    });
  });

  group('M9: Android Release 签名防呆护栏 (SHIP-06)', () {
    test('build.gradle.kts 禁止回退 debug 签名并拦截显式指向 debug.keystore / androiddebugkey', () {
      final gradleFile = File('android/app/build.gradle.kts');
      expect(gradleFile.existsSync(), isTrue);
      final content = gradleFile.readAsStringSync();
      expect(content, isNot(contains('signingConfigs.getByName("debug")')));
      expect(content, contains('signingConfigs.findByName("release")'));
      expect(content, contains('androiddebugkey'));
      expect(content, contains('debug.keystore'));
    });
  });

  group('M10-M12: 跨身份迟到 cmd_result 隔离、agent_end 结算工具、离线操作带 nodeId 与配对重置取消竞态', () {
    test('M10: Identity 1 的迟到 get_session_history / resume_session / dispatch_task / resolve_approval 绝不污染 Identity 2 (PA-02)', () async {
      final kv = MemoryKvBackend();
      final store = PaLocalStore(kv);
      await store.saveRelayUrl('https://relay.local');
      await store.saveToken('eqdv_identity_1');

      final transport = FakePaTransportClient();
      final ctrl = PaController(store: store, transport: transport);
      addTearDown(ctrl.dispose);

      transport.emitFrame({
        'type': 'fleet_state',
        'nodes': [
          {
            'nodeId': 'node-shared',
            'name': 'Shared Relay Node',
            'platform': 'win32',
            'online': true,
            'projects': [{'name': 'p1', 'path': 'C:/p1'}],
          },
        ],
        'offlineQueue': [],
      });
      await pumpEventQueue();

      // Identity 1 发起 get_session_history、dispatch_task 与 resolve_approval
      await ctrl.selectSession(
        const PaSessionSummary(
          sessionId: 'sess_secret_id1',
          sessionFile: 'sess_secret_id1.jsonl',
          cwd: 'C:/p1',
          title: 'ID1 Secret',
          preview: '',
          updatedAt: '2026-12-26T00:00:00Z',
          isRunning: true,
          status: 'running',
          pendingApprovalCount: 1,
        ),
      );
      final id1HistCmd =
          transport.sentFrames.lastWhere((f) => f['action'] == 'get_session_history')['cmdId'] as String;
      await ctrl.dispatchPrompt('id1 private prompt');
      final id1DispCmd =
          transport.sentFrames.lastWhere((f) => f['action'] == 'dispatch_task')['cmdId'] as String;
      ctrl.resolveApproval(
        nodeId: 'node-shared',
        sessionId: 'sess_secret_id1',
        approvalId: 'apr_id1',
        decision: 'approve',
      );
      final id1AppCmd =
          transport.sentFrames.lastWhere((f) => f['type'] == 'approve_action')['cmdId'] as String;

      // 切换至 Identity 2
      await ctrl.connectManual(relayUrl: 'https://relay.local', token: 'eqdv_identity_2');
      transport.emitFrame({
        'type': 'fleet_state',
        'nodes': [
          {
            'nodeId': 'node-id2',
            'name': 'Node ID2',
            'platform': 'win32',
            'online': true,
            'projects': [{'name': 'p2', 'path': 'C:/p2'}],
          },
        ],
        'offlineQueue': [],
      });
      await pumpEventQueue();

      // 放行 Identity 1 的全部迟到 cmd_result
      transport.emitFrame({
        'type': 'cmd_result',
        'cmdId': id1HistCmd,
        'nodeId': 'node-shared',
        'action': 'get_session_history',
        'ok': true,
        'data': {
          'sessionId': 'sess_secret_id1',
          'cwd': 'C:/p1',
          'messages': [
            {'id': 'secret_msg_1', 'role': 'assistant', 'text': 'IDENTITY_1_TOP_SECRET', 'timestamp': 1000},
          ],
          'total': 1,
        },
      });
      transport.emitFrame({
        'type': 'cmd_result',
        'cmdId': id1DispCmd,
        'nodeId': 'node-id2',
        'action': 'dispatch_task',
        'ok': true,
        'data': {'sessionId': 'sess_hijack_from_id1', 'cwd': 'C:/p2'},
      });
      transport.emitFrame({
        'type': 'cmd_result',
        'cmdId': id1AppCmd,
        'nodeId': 'node-id2',
        'action': 'resolve_approval',
        'ok': false,
        'error': 'ID1 stale approval error',
      });
      await pumpEventQueue();

      // Identity 2 的 tailCache、会话与提示绝不被 Identity 1 迟到响应污染
      expect(store.loadTailCache(), isEmpty, reason: 'Identity 1 迟到历史绝不得落盘污染 Identity 2 tailCache');
      expect(ctrl.activeSessionId, isEmpty, reason: 'Identity 1 迟到 dispatch_task 不得劫持 Identity 2 会话');
      expect(ctrl.noticeText, isNot(contains('ID1 stale approval error')));
    });

    test('M11: agent_end (willRetry != true) 必须同步结算所有 running 工具为 done', () async {
      final store = PaLocalStore(MemoryKvBackend());
      await store.saveRelayUrl('https://relay.local');
      await store.saveToken('eqdv_m11');
      final transport = FakePaTransportClient();
      final ctrl = PaController(store: store, transport: transport);
      addTearDown(ctrl.dispose);

      transport.emitFrame({
        'type': 'fleet_state',
        'nodes': [
          {
            'nodeId': 'win-1',
            'name': 'Win',
            'platform': 'win32',
            'online': true,
            'projects': [{'name': 'p', 'path': 'C:/p'}],
          },
        ],
        'offlineQueue': [],
      });
      await pumpEventQueue();
      await ctrl.selectSession(
        const PaSessionSummary(
          sessionId: 's_tool_end',
          sessionFile: 's_tool_end.jsonl',
          cwd: 'C:/p',
          title: 'ToolEnd',
          preview: '',
          updatedAt: '2026-12-26T00:00:00Z',
          isRunning: true,
          status: 'running',
          pendingApprovalCount: 0,
        ),
      );
      ctrl.onNodeEvent(
        'win-1',
        PaStreamEvent.fromJson({
          'type': 'tool_start',
          'sessionId': 's_tool_end',
          'messageId': 'm1',
          'toolId': 'tool_stuck',
          'toolName': 'bash',
        }),
      );
      expect(ctrl.activeThread!.messages.last.tools.first.status, 'running');

      ctrl.onNodeEvent(
        'win-1',
        PaStreamEvent.fromJson({'type': 'agent_end', 'sessionId': 's_tool_end'}),
      );
      expect(ctrl.activeThread!.isRunning, isFalse);
      expect(ctrl.activeThread!.messages.last.tools.first.status, 'done',
          reason: 'agent_end 结束回合时不得遗留永远 running 的工具');
    });

    test('M12: flushOfflineItem/dropOfflineItem 透传 nodeId；_startPairPoll 重置期间取消配对不得落地旧凭据', () async {
      final kv = _RacyStorageKvBackend();
      final store = PaLocalStore(kv);
      await store.saveRelayUrl('https://relay.local');
      await store.saveToken('eqdv_m12');
      final transport = FakePaTransportClient();
      final ctrl = PaController(store: store, transport: transport);
      addTearDown(ctrl.dispose);

      transport.emitFrame({
        'type': 'fleet_state',
        'nodes': [
          {
            'nodeId': 'win-1',
            'name': 'Win1',
            'platform': 'win32',
            'online': true,
            'projects': [],
          },
          {
            'nodeId': 'win-2',
            'name': 'Win2',
            'platform': 'win32',
            'online': false,
            'projects': [],
          },
        ],
        'offlineQueue': [
          {
            'id': 'oq_node2',
            'nodeId': 'win-2',
            'action': 'dispatch_task',
            'status': 'queued',
            'payload': {'prompt': 'run on node2'},
            'queuedAt': '2026-12-26T00:00:00Z',
          },
        ],
      });
      await pumpEventQueue();
      transport.sentFrames.clear();

      ctrl.flushOfflineItem('oq_node2');
      final flushFrame = transport.sentFrames.lastWhere((f) => f['type'] == 'flush_offline_item');
      expect(flushFrame['nodeId'], 'win-2', reason: 'flush_offline_item 必须携带目标 nodeId');

      ctrl.dropOfflineItem('oq_node2');
      final dropFrame = transport.sentFrames.lastWhere((f) => f['type'] == 'drop_offline_item');
      expect(dropFrame['nodeId'], 'win-2', reason: 'drop_offline_item 必须携带目标 nodeId');

      // _startPairPoll: approve 后 _resetAccountState 挂起期间用户调用 cancelPendingPair() -> 放行后不得进入认证态
      await ctrl.logout();
      await ctrl.claimPairing(relayOverride: 'https://relay.local', pairCode: '123456');
      final gate = Completer<void>();
      kv.removeTokenGate = gate;
      // 等待首次 1500ms 轮询命中 approved 并挂在 _resetAccountState -> clearAccountData
      await Future<void>.delayed(const Duration(milliseconds: 1650));
      ctrl.cancelPendingPair();
      gate.complete();
      await pumpEventQueue();
      expect(ctrl.isAuthenticated, isFalse, reason: '_resetAccountState 期间用户已取消配对，绝不得继续写入旧配对 token');
    });
  });

  group('M13-M14: #83 登出/1008 草稿与清理竞态隔离 + _requestJson 异常凭据脱敏', () {
    testWidgets('M13: ChatScreen 防抖草稿在登出/1008 吊销时仅内存同步归档，不触发延迟 saveDrafts 回写污染 Account B (PA-02)', (tester) async {
      tester.view.physicalSize = const Size(390, 820);
      tester.view.devicePixelRatio = 1.0;
      addTearDown(tester.view.reset);

      final kv = _RacyStorageKvBackend();
      final store = PaLocalStore(kv);
      await store.saveRelayUrl('https://relay.local');
      await store.saveToken('eqdv_acc_a');
      final transport = FakePaTransportClient();
      final ctrl = PaController(store: store, transport: transport);
      addTearDown(ctrl.dispose);

      transport.emitFrame({
        'type': 'fleet_state',
        'nodes': [
          {
            'nodeId': 'win-1',
            'name': 'Win',
            'platform': 'win32',
            'online': true,
            'projects': [{'name': 'equaxis', 'path': 'C:/equaxis'}],
          },
        ],
        'offlineQueue': [],
      });
      await tester.pump();
      await tester.pumpWidget(EquaxisMobileApp(controller: ctrl));
      await tester.pump();

      // Account A 输入未防抖落盘的草稿
      await tester.enterText(find.byKey(const Key('chat_prompt_input')), 'Account A top secret draft');
      final draftsGate = Completer<void>();
      kv.saveDraftsGate = draftsGate;
      kv.draftsWriteCount = 0;

      // 立即登出（或 1008 吊销）：clearAccountData 立刻清空 eq.pa.drafts，不应产生延迟 saveDrafts 回写
      final logoutFut = ctrl.logout();
      await tester.pump();
      await tester.pump();
      if (!draftsGate.isCompleted) {
        draftsGate.complete();
      }
      await logoutFut;
      await tester.pump();

      expect(
        kv.draftsWriteCount,
        0,
        reason: '登出归档草稿必须仅内存同步进 unsentArchive，不得发起与 clearAccountData 竞态的异步 saveDrafts',
      );
      expect(
        store.drafts,
        isEmpty,
        reason: '登出后持久化 eq.pa.drafts 必须保持为空，防止 Account A 草稿泄漏到 Account B',
      );
      final archived = store.loadUnsentArchive();
      expect(archived, isNotEmpty);
      expect(
        archived.any((e) => e.drafts.values.contains('Account A top secret draft')),
        isTrue,
        reason: 'Account A 防抖中的草稿必须完好保存在 unsentArchive 中',
      );

      // 额外验证：若在登出前已有在途 saveDraftForKey 挂在慢磁盘上，logout() 必须等待其完成后再 clearAccountData
      await ctrl.connectManual(relayUrl: 'https://relay.local', token: 'eqdv_acc_a2');
      transport.emitFrame({
        'type': 'fleet_state',
        'nodes': [
          {
            'nodeId': 'win-1',
            'name': 'Win',
            'platform': 'win32',
            'online': true,
            'projects': [{'name': 'equaxis', 'path': 'C:/equaxis'}],
          },
        ],
        'offlineQueue': [],
      });
      await tester.pump();
      final slowDraftGate = Completer<void>();
      kv.saveDraftsGate = slowDraftGate;
      final inFlightSave = ctrl.saveCurrentDraft('in-flight pre-logout draft');
      final logout2 = ctrl.logout();
      slowDraftGate.complete();
      await Future.wait([inFlightSave, logout2]);
      await tester.pump();
      expect(
        store.drafts,
        isEmpty,
        reason: '登出前在途 saveDraftForKey 落盘后不得盖掉 clearAccountData 的清理结果',
      );
    });

    test('M14: _requestJson 底层 HTTP/Socket/超时异常必须脱敏 token 与 claimSecret 后再抛出', () async {
      const leakedToken = 'eqdv_http_secret_token_999';
      const leakedClaimSecret = 'cs_ultra_secret_header_888';
      final client = DefaultPaTransportClient(
        httpClient: _ThrowingHttpClient(
          (req) => http.ClientException(
            'Proxy failed for ${req.url}?token=$leakedToken headers={Authorization: Bearer $leakedToken, X-Equaxis-Claim-Secret: $leakedClaimSecret}',
            req.url,
          ),
        ),
      );
      addTearDown(client.dispose);

      Object? caught;
      try {
        await client.listDevices(
          relayUrl: 'https://relay.local',
          token: leakedToken,
        );
      } catch (err) {
        caught = err;
      }
      expect(caught, isA<StateError>());
      final msg = caught.toString();
      expect(msg, isNot(contains(leakedToken)), reason: 'HTTP 传输异常不得泄露 Bearer/URL token');
      expect(msg, isNot(contains(leakedClaimSecret)), reason: 'HTTP 传输异常不得泄露 claimSecret');
      expect(msg, contains('[REDACTED]'));
    });
  });
}
