import 'dart:io';
import 'package:equaxis_mobile/main.dart';
import 'package:equaxis_mobile/models/pa_protocol.dart';
import 'package:equaxis_mobile/state/pa_controller.dart';
import 'package:equaxis_mobile/storage/local_store.dart';
import 'package:equaxis_mobile/theme/equaxis_theme.dart';
import 'package:equaxis_mobile/ui/diff_screen.dart';
import 'package:equaxis_mobile/ui/files_screen.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'pa_protocol_and_controller_test.dart';

// 1x1 透明 PNG 的真实合法 Base64 Data URL
const String _kValid1x1PngDataUrl =
    'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

void _emitMultiNodeFleet(FakePaTransportClient transport) {
  transport.emitFrame({
    'type': 'fleet_state',
    'nodes': [
      {
        'nodeId': 'win-1',
        'name': '主力台式机',
        'platform': 'win32',
        'online': true,
        'projects': [
          {'name': 'equaxis', 'path': 'C:/work/equaxis'},
          {'name': 'other-repo', 'path': 'C:/work/other-repo'},
        ],
      },
      {
        'nodeId': 'mac-2',
        'name': 'Mac Studio',
        'platform': 'darwin',
        'online': true,
        'projects': [
          {'name': 'mac-proj', 'path': '/Users/dev/mac-proj'},
        ],
      },
    ],
    'offlineQueue': [],
  });
}

void main() {
  group('list_files / read_file 白名单协议解析与异常输入防护', () {
    test('严格过滤畸形字段、非法 kind/mediaKind/dataUrl、负数字节与深层递归嵌套', () {
      // 构造 30 层深度嵌套目录载荷，验证递归深度保护且不栈溢出
      Map<String, dynamic> deepNode = {
        'name': 'leaf.txt',
        'relPath': 'deep/leaf.txt',
        'kind': 'file',
        'size': 12,
      };
      for (var i = 30; i >= 0; i--) {
        deepNode = {
          'name': 'd$i',
          'relPath': 'd$i',
          'kind': 'dir',
          'children': [deepNode],
        };
      }

      final ov = PaRemoteFilesOverview.fromJson({
        'ok': true,
        'root': 'C:/work/equaxis',
        'dirPath': '/src/sub/',
        'nodes': [
          'not_a_map',
          123,
          {'name': 42, 'relPath': 'bad.txt', 'kind': 'file'},
          {'name': 'escape', 'relPath': 'bad\u0000path', 'kind': 'file'},
          {'name': 'link', 'relPath': 'link', 'kind': 'symlink'},
          {'name': 'ok.dart', 'relPath': r'src\ok.dart', 'kind': 'file', 'size': -99},
          deepNode,
        ],
      });

      expect(ov.ok, isTrue);
      expect(ov.dirPath, 'src/sub');
      expect(ov.truncated, isTrue, reason: '超过最大深度应自动标记 truncated');
      expect(ov.nodes.length, 2);
      expect(ov.nodes[0].name, 'ok.dart');
      expect(ov.nodes[0].relPath, 'src/ok.dart');
      expect(ov.nodes[0].size, isNull, reason: '负数 size 应被白名单清洗为 null');

      // 检查深度截断不超过 kMaxRemoteFileTreeDepth
      var depth = 0;
      PaRemoteFileNode? cur = ov.nodes[1];
      while (cur != null && cur.children != null && cur.children!.isNotEmpty) {
        depth += 1;
        cur = cur.children!.first;
      }
      expect(depth, lessThanOrEqualTo(kMaxRemoteFileTreeDepth));

      // read_file 畸形字段清洗：非法 mediaKind、非 data: URL、错误类型 content、畸形 base64
      final badFile = PaRemoteFileReadState.fromJson({
        'ok': true,
        'file': {
          'relPath': 'assets/evil.png',
          'content': {'unexpected': 'object'},
          'bytes': -10,
          'lines': double.nan,
          'truncated': 'not_bool',
          'binary': true,
          'mediaKind': 'executable',
          'mimeType': 999,
          'dataUrl': 'javascript:alert(1)',
        },
      });
      expect(badFile.ok, isTrue);
      expect(badFile.content, '');
      expect(badFile.bytes, 0);
      expect(badFile.lines, 0);
      expect(badFile.truncated, isFalse);
      expect(badFile.mediaKind, isNull);
      expect(badFile.mimeType, isNull);
      expect(badFile.dataUrl, isNull);
      expect(badFile.decodeImageBytes(), isNull);

      // 畸形 base64 图片 dataUrl 安全返回 null 不抛异常
      final brokenImg = PaRemoteFileReadState.fromJson({
        'ok': true,
        'file': {
          'relPath': 'broken.png',
          'content': '',
          'bytes': 10,
          'lines': 0,
          'truncated': false,
          'binary': true,
          'mediaKind': 'image',
          'mimeType': 'image/png',
          'dataUrl': 'data:image/png;base64,%%%INVALID%%%',
        },
      });
      expect(brokenImg.decodeImageBytes(), isNull);

      // 合法 1x1 PNG dataUrl 正常解码
      final validImg = PaRemoteFileReadState.fromJson({
        'ok': true,
        'file': {
          'relPath': 'logo.png',
          'content': '',
          'bytes': 68,
          'lines': 0,
          'truncated': false,
          'binary': true,
          'mediaKind': 'image',
          'mimeType': 'image/png',
          'dataUrl': _kValid1x1PngDataUrl,
        },
      });
      expect(validImg.decodeImageBytes(), isNotNull);
      expect(validImg.decodeImageBytes()!.length, greaterThan(10));
    });
  });

  group('PaController 文件浏览、切节点/切目录竞态隔离与 Working/Staged Diff 分开缓存', () {
    test('filesReqGen/fileReadReqGen 与 nodeId+cwd 拦截晚到慢响应，切节点/切项目/登出清空缓存', () async {
      final store = PaLocalStore(MemoryKvBackend());
      await store.saveRelayUrl('https://relay.local');
      await store.saveToken('eqdv_files_race');

      final transport = FakePaTransportClient();
      final ctrl = PaController(store: store, transport: transport);
      addTearDown(ctrl.dispose);

      _emitMultiNodeFleet(transport);
      await pumpEventQueue();
      transport.sentFrames.clear();

      // 1) 连续请求 dirA 与 dirB，dirA 响应晚到不得覆盖 dirB
      ctrl.loadFiles(dirPath: 'dirA', maxDepth: 9); // maxDepth 应被钳制为 3
      final reqA = transport.sentFrames.lastWhere((f) => f['action'] == 'list_files');
      expect(reqA['payload']?['maxDepth'], 3);
      expect(reqA['payload']?['dirPath'], 'dirA');

      ctrl.loadFiles(dirPath: 'dirB', maxDepth: 2);
      final reqB = transport.sentFrames.lastWhere((f) => f['action'] == 'list_files');

      transport.emitFrame({
        'type': 'cmd_result',
        'cmdId': reqB['cmdId'],
        'nodeId': 'win-1',
        'action': 'list_files',
        'ok': true,
        'data': {
          'ok': true,
          'root': 'C:/work/equaxis',
          'dirPath': 'dirB',
          'nodes': [
            {'name': 'b.dart', 'relPath': 'dirB/b.dart', 'kind': 'file', 'size': 42},
          ],
        },
      });
      // dirA 慢响应晚到
      transport.emitFrame({
        'type': 'cmd_result',
        'cmdId': reqA['cmdId'],
        'nodeId': 'win-1',
        'action': 'list_files',
        'ok': true,
        'data': {
          'ok': true,
          'root': 'C:/work/equaxis',
          'dirPath': 'dirA',
          'nodes': [
            {'name': 'stale_a.dart', 'relPath': 'dirA/stale_a.dart', 'kind': 'file', 'size': 10},
          ],
        },
      });
      await pumpEventQueue();
      expect(ctrl.filesOverview.dirPath, 'dirB');
      expect(ctrl.filesOverview.nodes.map((n) => n.name), ['b.dart']);

      // 2) 连续读取 file1 与 file2，file1 晚到不得覆盖 file2
      ctrl.loadFileContent('dirB/file1.dart');
      final readReq1 = transport.sentFrames.lastWhere((f) => f['action'] == 'read_file');
      ctrl.loadFileContent('dirB/file2.dart');
      final readReq2 = transport.sentFrames.lastWhere((f) => f['action'] == 'read_file');

      transport.emitFrame({
        'type': 'cmd_result',
        'cmdId': readReq2['cmdId'],
        'nodeId': 'win-1',
        'action': 'read_file',
        'ok': true,
        'data': {
          'ok': true,
          'file': {
            'relPath': 'dirB/file2.dart',
            'content': 'final winner = 2;',
            'bytes': 17,
            'lines': 1,
            'truncated': false,
            'binary': false,
          },
        },
      });
      transport.emitFrame({
        'type': 'cmd_result',
        'cmdId': readReq1['cmdId'],
        'nodeId': 'win-1',
        'action': 'read_file',
        'ok': true,
        'data': {
          'ok': true,
          'file': {
            'relPath': 'dirB/file1.dart',
            'content': 'stale content',
            'bytes': 13,
            'lines': 1,
            'truncated': false,
            'binary': false,
          },
        },
      });
      await pumpEventQueue();
      expect(ctrl.fileContent.relPath, 'dirB/file2.dart');
      expect(ctrl.fileContent.content, 'final winner = 2;');

      // 3) 切换项目目录清空文件树与文件预览，且旧项目响应被丢弃
      ctrl.loadFileContent('dirB/pending_before_switch.dart');
      final staleBeforeProjSwitch = transport.sentFrames.lastWhere((f) => f['action'] == 'read_file');
      await ctrl.selectProject('C:/work/other-repo');
      expect(ctrl.filesOverview.nodes, isEmpty);
      expect(ctrl.fileContent.relPath, '');
      expect(ctrl.fileContent.loading, isFalse);

      transport.emitFrame({
        'type': 'cmd_result',
        'cmdId': staleBeforeProjSwitch['cmdId'],
        'nodeId': 'win-1',
        'action': 'read_file',
        'ok': true,
        'data': {
          'ok': true,
          'file': {
            'relPath': 'dirB/pending_before_switch.dart',
            'content': 'should be dropped',
            'bytes': 17,
            'lines': 1,
            'truncated': false,
            'binary': false,
          },
        },
      });
      await pumpEventQueue();
      expect(ctrl.fileContent.relPath, '');

      // 4) 切换节点清空文件缓存，且旧节点响应被丢弃
      ctrl.loadFiles(dirPath: '');
      final winListReq = transport.sentFrames.lastWhere((f) => f['action'] == 'list_files');
      await ctrl.selectNode('mac-2');
      expect(ctrl.filesLoading, isFalse);
      transport.emitFrame({
        'type': 'cmd_result',
        'cmdId': winListReq['cmdId'],
        'nodeId': 'win-1',
        'action': 'list_files',
        'ok': true,
        'data': {
          'ok': true,
          'root': 'C:/work/other-repo',
          'dirPath': '',
          'nodes': [
            {'name': 'win_only.dart', 'relPath': 'win_only.dart', 'kind': 'file'},
          ],
        },
      });
      await pumpEventQueue();
      expect(ctrl.filesOverview.nodes, isEmpty);

      // 5) Diff 按 (path, staged) 分开缓存互不覆盖
      ctrl.loadDiffFile('lib/app.dart', staged: false);
      final diffWorkingReq = transport.sentFrames.lastWhere((f) => f['action'] == 'get_diff_file');
      expect(diffWorkingReq['payload']?['staged'], isFalse);

      ctrl.loadDiffFile('lib/app.dart', staged: true);
      final diffStagedReq = transport.sentFrames.lastWhere((f) => f['action'] == 'get_diff_file');
      expect(diffStagedReq['payload']?['staged'], isTrue);

      transport.emitFrame({
        'type': 'cmd_result',
        'cmdId': diffWorkingReq['cmdId'],
        'nodeId': 'mac-2',
        'action': 'get_diff_file',
        'ok': true,
        'data': {'ok': true, 'filePath': 'lib/app.dart', 'patch': '+working_line', 'truncated': false},
      });
      transport.emitFrame({
        'type': 'cmd_result',
        'cmdId': diffStagedReq['cmdId'],
        'nodeId': 'mac-2',
        'action': 'get_diff_file',
        'ok': true,
        'data': {'ok': true, 'filePath': 'lib/app.dart', 'patch': '+staged_line', 'truncated': false},
      });
      await pumpEventQueue();

      expect(ctrl.diffPatchFor('lib/app.dart', staged: false)?.patch, '+working_line');
      expect(ctrl.diffPatchFor('lib/app.dart', staged: true)?.patch, '+staged_line');
    });
  });

  group('FilesScreen 与 DiffScreen 窄屏渲染与端到端交互', () {
    testWidgets('FilesScreen 支持目录展开、懒加载面包屑、筛选、代码/图片/二进制预览与引用到对话', (tester) async {
      tester.view.physicalSize = const Size(360, 780);
      tester.view.devicePixelRatio = 1.0;
      addTearDown(tester.view.reset);

      final store = PaLocalStore(MemoryKvBackend());
      await store.saveRelayUrl('https://relay.local');
      await store.saveToken('eqdv_files_ui');

      final transport = FakePaTransportClient();
      final ctrl = PaController(store: store, transport: transport);
      addTearDown(ctrl.dispose);

      _emitMultiNodeFleet(transport);
      await tester.pump();

      await tester.pumpWidget(EquaxisMobileApp(controller: ctrl));
      await tester.pump();

      // 从 ChatScreen 顶栏点击文件图标进入 FilesScreen（不调用 pumpAndSettle，避免把 25s 超时时钟推进完毕）
      await tester.tap(find.byKey(const Key('chat_open_files_btn')));
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 350));
      expect(find.byType(FilesScreen), findsOneWidget);

      final listRootReq = transport.sentFrames.lastWhere((f) => f['action'] == 'list_files');
      transport.emitFrame({
        'type': 'cmd_result',
        'cmdId': listRootReq['cmdId'],
        'nodeId': 'win-1',
        'action': 'list_files',
        'ok': true,
        'data': {
          'ok': true,
          'root': 'C:/work/equaxis',
          'dirPath': '',
          'truncated': true,
          'nodes': [
            {
              'name': 'lib',
              'relPath': 'lib',
              'kind': 'dir',
              'children': [
                {'name': 'main.dart', 'relPath': 'lib/main.dart', 'kind': 'file', 'size': 2048},
              ],
            },
            {
              'name': 'assets',
              'relPath': 'assets',
              'kind': 'dir',
              // children 为 null -> 触发懒加载子目录
            },
            {'name': 'README.md', 'relPath': 'README.md', 'kind': 'file', 'size': 512},
          ],
        },
      });
      await tester.pump();

      // 1) 点击预加载的 lib 目录展开显示 main.dart
      await tester.pump();
      expect(find.byKey(const Key('files_truncated_banner')), findsOneWidget);
      expect(find.text('lib'), findsOneWidget);
      expect(find.text('assets'), findsOneWidget);

      await tester.tap(find.text('lib'));
      await tester.pump();
      expect(find.text('main.dart'), findsOneWidget);

      // 2) 点击未预加载的 assets 目录 -> 发送 list_files(dirPath: 'assets') 并更新面包屑
      await tester.tap(find.text('assets'));
      await tester.pump();
      final listAssetsReq = transport.sentFrames.lastWhere(
        (f) => f['action'] == 'list_files' && f['payload']?['dirPath'] == 'assets',
      );
      transport.emitFrame({
        'type': 'cmd_result',
        'cmdId': listAssetsReq['cmdId'],
        'nodeId': 'win-1',
        'action': 'list_files',
        'ok': true,
        'data': {
          'ok': true,
          'root': 'C:/work/equaxis',
          'dirPath': 'assets',
          'nodes': [
            {'name': 'logo.png', 'relPath': 'assets/logo.png', 'kind': 'file', 'size': 68},
            {'name': 'spec.pdf', 'relPath': 'assets/spec.pdf', 'kind': 'file', 'size': 10240},
          ],
        },
      });
      await tester.pump();
      await tester.pump();
      expect(find.text('logo.png'), findsOneWidget);
      expect(find.text('spec.pdf'), findsOneWidget);

      // 3) 点击图片文件 logo.png -> 解码并渲染 Image.memory
      await tester.tap(find.text('logo.png'));
      await tester.pump();
      final readImgReq = transport.sentFrames.lastWhere(
        (f) => f['action'] == 'read_file' && f['payload']?['filePath'] == 'assets/logo.png',
      );
      transport.emitFrame({
        'type': 'cmd_result',
        'cmdId': readImgReq['cmdId'],
        'nodeId': 'win-1',
        'action': 'read_file',
        'ok': true,
        'data': {
          'ok': true,
          'file': {
            'relPath': 'assets/logo.png',
            'content': '',
            'bytes': 68,
            'lines': 0,
            'truncated': false,
            'binary': true,
            'mediaKind': 'image',
            'mimeType': 'image/png',
            'dataUrl': _kValid1x1PngDataUrl,
          },
        },
      });
      await tester.pump();
      await tester.pump();
      expect(find.byKey(const Key('file_image_preview')), findsOneWidget);

      // 返回树并点击二进制 PDF 文件 -> 展示友好元信息卡片
      await tester.tap(find.byKey(const Key('files_back_to_tree_btn')));
      await tester.pump();
      await tester.tap(find.text('spec.pdf'));
      await tester.pump();
      final readPdfReq = transport.sentFrames.lastWhere(
        (f) => f['action'] == 'read_file' && f['payload']?['filePath'] == 'assets/spec.pdf',
      );
      transport.emitFrame({
        'type': 'cmd_result',
        'cmdId': readPdfReq['cmdId'],
        'nodeId': 'win-1',
        'action': 'read_file',
        'ok': true,
        'data': {
          'ok': true,
          'file': {
            'relPath': 'assets/spec.pdf',
            'content': '',
            'bytes': 10240,
            'lines': 0,
            'truncated': false,
            'binary': true,
            'mediaKind': 'pdf',
            'mimeType': 'application/pdf',
          },
        },
      });
      await tester.pump();
      await tester.pump();
      expect(find.byKey(const Key('file_binary_meta_card')), findsOneWidget);

      // 返回目录树并点击面包屑根目录返回
      await tester.tap(find.byKey(const Key('files_back_to_tree_btn')));
      await tester.pump();
      await tester.tap(find.descendant(
        of: find.byKey(const Key('files_breadcrumb_bar')),
        matching: find.text('equaxis'),
      ));
      await tester.pump();

      // 关键字筛选定位 main.dart 并打开文本代码预览（含 truncated 256 KiB 提示）
      await tester.enterText(find.byKey(const Key('files_filter_input')), 'main');
      await tester.pump();
      expect(find.text('main.dart'), findsOneWidget);
      expect(find.text('README.md'), findsNothing);

      await tester.tap(find.text('main.dart'));
      await tester.pump();
      final readCodeReq = transport.sentFrames.lastWhere(
        (f) => f['action'] == 'read_file' && f['payload']?['filePath'] == 'lib/main.dart',
      );
      transport.emitFrame({
        'type': 'cmd_result',
        'cmdId': readCodeReq['cmdId'],
        'nodeId': 'win-1',
        'action': 'read_file',
        'ok': true,
        'data': {
          'ok': true,
          'file': {
            'relPath': 'lib/main.dart',
            'content': 'void main() {\n  runApp(app);\n}',
            'bytes': 262200,
            'lines': 3,
            'truncated': true,
            'binary': false,
          },
        },
      });
      await tester.pump();
      await tester.pump();

      expect(find.byKey(const Key('file_truncated_banner')), findsOneWidget);
      expect(find.byKey(const Key('file_code_list')), findsOneWidget);
      expect(find.text('void main() {'), findsOneWidget);
      expect(find.byKey(const Key('file_copy_path_btn')), findsOneWidget);
      expect(find.byKey(const Key('file_copy_content_btn')), findsOneWidget);

      // 点击「引用到对话」-> 返回 ChatScreen 且输入框注入 @lib/main.dart
      await tester.tap(find.byKey(const Key('file_quote_chat_btn')));
      await tester.pumpAndSettle();

      expect(find.byType(FilesScreen), findsNothing);
      final promptField = tester.widget<TextField>(find.byKey(const Key('chat_prompt_input')));
      expect(promptField.controller?.text, contains('@lib/main.dart'));
    });

    testWidgets('DiffScreen 在 412dp 窄屏支持未暂存/已暂存切换、文件名搜索、增删行总计、查看原文件与引用到对话', (tester) async {
      tester.view.physicalSize = const Size(412, 915);
      tester.view.devicePixelRatio = 1.0;
      addTearDown(tester.view.reset);

      final store = PaLocalStore(MemoryKvBackend());
      await store.saveRelayUrl('https://relay.local');
      await store.saveToken('eqdv_diff_ui');

      final transport = FakePaTransportClient();
      final ctrl = PaController(store: store, transport: transport);
      addTearDown(ctrl.dispose);

      _emitMultiNodeFleet(transport);
      await tester.pump();

      await tester.pumpWidget(EquaxisMobileApp(controller: ctrl));
      await tester.pump();

      // 从 ChatScreen 进入 DiffScreen（推进路由动画 350ms 而不触发 25s 请求超时）
      await tester.tap(find.byKey(const Key('chat_open_diff_btn')));
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 350));
      expect(find.byType(DiffScreen), findsOneWidget);

      final diffReq = transport.sentFrames.lastWhere((f) => f['action'] == 'get_diff');
      transport.emitFrame({
        'type': 'cmd_result',
        'cmdId': diffReq['cmdId'],
        'nodeId': 'win-1',
        'action': 'get_diff',
        'ok': true,
        'data': {
          'ok': true,
          'cwd': 'C:/work/equaxis',
          'branch': 'feat/mobile-wss',
          'files': [
            {'path': 'lib/transport/pa_transport.dart', 'status': 'M', 'added': 20, 'removed': 5},
            {'path': 'lib/ui/files_screen.dart', 'status': 'A', 'added': 100, 'removed': 0},
          ],
        },
      });
      await tester.pump();
      await tester.pump();

      // 验证增删行总计胶囊
      expect(find.byKey(const Key('diff_totals_pill')), findsOneWidget);
      expect(find.text('2 文件'), findsOneWidget);
      expect(find.text('+120'), findsOneWidget);
      expect(find.text('-5'), findsOneWidget);

      // 首文件自动发起 Working (staged: false) 补丁拉取
      final workingReq = transport.sentFrames.lastWhere((f) => f['action'] == 'get_diff_file');
      expect(workingReq['payload']?['staged'], isFalse);
      transport.emitFrame({
        'type': 'cmd_result',
        'cmdId': workingReq['cmdId'],
        'nodeId': 'win-1',
        'action': 'get_diff_file',
        'ok': true,
        'data': {
          'ok': true,
          'filePath': 'lib/transport/pa_transport.dart',
          'patch': '@@ -1,1 +1,2 @@\n+Future<void> reconnectNow();',
          'truncated': false,
        },
      });
      await tester.pump();
      await tester.pump();
      expect(find.text('+Future<void> reconnectNow();'), findsOneWidget);

      // 切换至「已暂存 (Staged)」-> 透传 staged: true 并独立展示
      await tester.tap(find.byKey(const Key('diff_mode_staged')));
      await tester.pump();
      final stagedReq = transport.sentFrames.lastWhere(
        (f) => f['action'] == 'get_diff_file' && f['payload']?['staged'] == true,
      );
      transport.emitFrame({
        'type': 'cmd_result',
        'cmdId': stagedReq['cmdId'],
        'nodeId': 'win-1',
        'action': 'get_diff_file',
        'ok': true,
        'data': {
          'ok': true,
          'filePath': 'lib/transport/pa_transport.dart',
          'patch': '@@ -10,1 +10,2 @@\n+staged_snapshot_change',
          'truncated': false,
        },
      });
      await tester.pump();
      await tester.pump();
      expect(find.text('+staged_snapshot_change'), findsOneWidget);

      // 切回未暂存，直接命中本地独立缓存无需覆写
      await tester.tap(find.byKey(const Key('diff_mode_working')));
      await tester.pump();
      expect(find.text('+Future<void> reconnectNow();'), findsOneWidget);

      // 文件名搜索过滤实时更新列表与总计
      await tester.enterText(find.byKey(const Key('diff_filter_input')), 'files_screen');
      await tester.pump();
      expect(find.text('1 文件'), findsOneWidget);
      expect(find.text('+100'), findsOneWidget);

      // 补丁头点击「原文件」跳转到 FilesScreen 并直接加载对应文件
      await tester.tap(find.byKey(const Key('diff_open_source_btn')));
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 350));
      expect(find.byType(FilesScreen), findsOneWidget);
      expect(
        transport.sentFrames.any(
          (f) => f['action'] == 'read_file' && f['payload']?['filePath'] == 'lib/transport/pa_transport.dart',
        ),
        isTrue,
      );

      // 返回 DiffScreen 并点击「引用」注入到 ChatScreen 草稿
      await tester.tap(
        find.descendant(of: find.byType(FilesScreen), matching: find.byTooltip('Back')),
      );
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 500));
      await tester.pump();
      await tester.tap(find.byKey(const Key('diff_quote_chat_btn')));
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 500));
      await tester.pump();
      expect(find.byType(DiffScreen), findsNothing);
      final promptField = tester.widget<TextField>(find.byKey(const Key('chat_prompt_input')));
      expect(promptField.controller?.text, contains('@lib/transport/pa_transport.dart'));
    });

    test('无响应时 commandTimeout 自动结束 diffLoading / filesLoading / fileContent.loading，避免永久转圈', () async {
      final store = PaLocalStore(MemoryKvBackend());
      await store.saveRelayUrl('https://relay.local');
      await store.saveToken('eqdv_ro_timeout');

      final transport = FakePaTransportClient();
      final ctrl = PaController(
        store: store,
        transport: transport,
        commandTimeout: const Duration(milliseconds: 30),
      );
      addTearDown(ctrl.dispose);

      _emitMultiNodeFleet(transport);
      await pumpEventQueue();

      ctrl.loadDiff();
      ctrl.loadFiles();
      ctrl.loadFileContent('lib/main.dart');
      expect(ctrl.diffLoading, isTrue);
      expect(ctrl.filesLoading, isTrue);
      expect(ctrl.fileContent.loading, isTrue);

      await Future<void>.delayed(const Duration(milliseconds: 60));
      expect(ctrl.diffLoading, isFalse);
      expect(ctrl.diffOverview.error, contains('超时'));
      expect(ctrl.filesLoading, isFalse);
      expect(ctrl.filesOverview.error, contains('超时'));
      expect(ctrl.fileContent.loading, isFalse);
      expect(ctrl.fileContent.error, contains('超时'));
    });

    test('isDeletedDiffStatus 兼容大小写与短/全称状态且不误判 added / modified / renamed / untracked', () {
      for (final deleted in ['D', 'd', 'AD', 'MD', ' D ', 'deleted', 'DELETED']) {
        expect(isDeletedDiffStatus(deleted), isTrue, reason: '"$deleted" 应识别为删除态');
      }
      for (final other in ['A', 'M', 'R', '??', 'added', 'modified', 'renamed', 'untracked', '']) {
        expect(isDeletedDiffStatus(other), isFalse, reason: '"$other" 不得误判为删除态');
      }
    });

    testWidgets('DiffScreen 使用 ListView.builder 虚拟化渲染 5000 行大补丁，避免一次性全量构建', (tester) async {
      tester.view.physicalSize = const Size(412, 915);
      tester.view.devicePixelRatio = 1.0;
      addTearDown(tester.view.reset);

      final store = PaLocalStore(MemoryKvBackend());
      await store.saveRelayUrl('https://relay.local');
      await store.saveToken('eqdv_big_diff');

      final transport = FakePaTransportClient();
      final ctrl = PaController(store: store, transport: transport);
      addTearDown(ctrl.dispose);

      _emitMultiNodeFleet(transport);
      await tester.pump();

      await tester.pumpWidget(
        EquaxisMobileApp(
          controller: ctrl,
        ),
      );
      await tester.pump();
      await tester.tap(find.byKey(const Key('chat_open_diff_btn')));
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 350));

      final diffReq = transport.sentFrames.lastWhere((f) => f['action'] == 'get_diff');
      transport.emitFrame({
        'type': 'cmd_result',
        'cmdId': diffReq['cmdId'],
        'nodeId': 'win-1',
        'action': 'get_diff',
        'ok': true,
        'data': {
          'ok': true,
          'cwd': 'C:/work/equaxis',
          'files': [
            {'path': 'lib/huge.dart', 'status': 'modified', 'added': 5000, 'removed': 0},
          ],
        },
      });
      await tester.pump();
      await tester.pump();

      final patchReq = transport.sentFrames.lastWhere((f) => f['action'] == 'get_diff_file');
      final bigPatch = List.generate(5000, (i) => '+final line_$i = $i;').join('\n');
      transport.emitFrame({
        'type': 'cmd_result',
        'cmdId': patchReq['cmdId'],
        'nodeId': 'win-1',
        'action': 'get_diff_file',
        'ok': true,
        'data': {
          'ok': true,
          'filePath': 'lib/huge.dart',
          'patch': bigPatch,
          'truncated': false,
        },
      });
      await tester.pump();
      await tester.pump();

      expect(find.byKey(const Key('diff_patch_list')), findsOneWidget);
      expect(find.text('+final line_0 = 0;'), findsOneWidget);
      // 确认第 4999 行未在首屏被全量构建，证明 ListView.builder 虚拟化生效
      expect(find.text('+final line_4999 = 4999;'), findsNothing);
    });

    testWidgets('FilesScreen 记忆化防 35ms 流式重复解码/拆分、超长行宽度封顶且自动切节点后自动重载目录', (tester) async {
      tester.view.physicalSize = const Size(412, 915);
      tester.view.devicePixelRatio = 1.0;
      addTearDown(tester.view.reset);

      final store = PaLocalStore(MemoryKvBackend());
      await store.saveRelayUrl('https://relay.local');
      await store.saveToken('eqdv_files_memo');

      final transport = FakePaTransportClient();
      final ctrl = PaController(store: store, transport: transport);
      addTearDown(ctrl.dispose);

      _emitMultiNodeFleet(transport);
      await tester.pump();

      final cache = FilesPreviewMemoCache();
      await tester.pumpWidget(
        MaterialApp(
          theme: buildEquaxisTheme(ctrl.themeMode),
          home: FilesScreen(controller: ctrl, previewCache: cache),
        ),
      );
      await tester.pump();

      final listWin1 = transport.sentFrames.lastWhere((f) => f['action'] == 'list_files');
      expect(listWin1['nodeId'], 'win-1');
      transport.emitFrame({
        'type': 'cmd_result',
        'cmdId': listWin1['cmdId'],
        'nodeId': 'win-1',
        'action': 'list_files',
        'ok': true,
        'data': {
          'ok': true,
          'root': 'C:/work/equaxis',
          'dirPath': '',
          'nodes': [
            {'name': 'logo.png', 'relPath': 'logo.png', 'kind': 'file', 'size': 68},
            {'name': 'minified.js', 'relPath': 'minified.js', 'kind': 'file', 'size': 200000},
          ],
        },
      });
      await tester.pump();
      await tester.pump();

      // 1) 打开图片并持续注入 8 次后台流式 node_events -> 图片仅 Base64 解码 1 次
      await tester.tap(find.text('logo.png'));
      await tester.pump();
      final readImgReq = transport.sentFrames.lastWhere((f) => f['action'] == 'read_file');
      transport.emitFrame({
        'type': 'cmd_result',
        'cmdId': readImgReq['cmdId'],
        'nodeId': 'win-1',
        'action': 'read_file',
        'ok': true,
        'data': {
          'ok': true,
          'file': {
            'relPath': 'logo.png',
            'content': '',
            'bytes': 68,
            'lines': 0,
            'truncated': false,
            'binary': true,
            'mediaKind': 'image',
            'mimeType': 'image/png',
            'dataUrl': _kValid1x1PngDataUrl,
          },
        },
      });
      await tester.pump();
      await tester.pump();
      expect(find.byKey(const Key('file_image_preview')), findsOneWidget);
      expect(cache.imageDecodeCount, 1);

      for (var i = 0; i < 8; i++) {
        transport.emitFrame({
          'type': 'node_events',
          'nodeId': 'win-1',
          'events': [
            {'type': 'text_delta', 'sessionId': 'bg_sess', 'delta': 'chunk-$i'},
          ],
        });
        await tester.pump();
      }
      expect(cache.imageDecodeCount, 1, reason: '后台流式刷新不得重复 Base64 解码同一张图片');

      // 2) 打开 200,000 字符超长单行文件 -> 仅 split 1 次且横向视口宽被封顶 <= kMaxCodeViewportWidth
      await tester.tap(find.byKey(const Key('files_back_to_tree_btn')));
      await tester.pump();
      await tester.tap(find.text('minified.js'));
      await tester.pump();
      final readMinReq = transport.sentFrames.lastWhere((f) => f['action'] == 'read_file');
      transport.emitFrame({
        'type': 'cmd_result',
        'cmdId': readMinReq['cmdId'],
        'nodeId': 'win-1',
        'action': 'read_file',
        'ok': true,
        'data': {
          'ok': true,
          'file': {
            'relPath': 'minified.js',
            'content': 'x' * 200000,
            'bytes': 200000,
            'lines': 1,
            'truncated': false,
            'binary': false,
          },
        },
      });
      await tester.pump();
      await tester.pump();
      expect(find.byKey(const Key('file_code_list')), findsOneWidget);
      expect(cache.codeSplitCount, 1);

      for (var i = 0; i < 6; i++) {
        transport.emitFrame({
          'type': 'node_events',
          'nodeId': 'win-1',
          'events': [
            {'type': 'text_delta', 'sessionId': 'bg_sess', 'delta': 'more-$i'},
          ],
        });
        await tester.pump();
      }
      expect(cache.codeSplitCount, 1, reason: '后台流式刷新不得重复拆分同一份代码文件');

      final codeListSize = tester.getSize(find.byKey(const Key('file_code_list')));
      expect(codeListSize.width, lessThanOrEqualTo(kMaxCodeViewportWidth));

      // 3) win-1 下线导致自动切至 mac-2 -> FilesScreen 自动退出旧文件态并向 mac-2 发起 list_files，绝不留空白
      transport.sentFrames.clear();
      transport.emitFrame({
        'type': 'fleet_state',
        'nodes': [
          {
            'nodeId': 'win-1',
            'name': '主力台式机',
            'platform': 'win32',
            'online': false,
            'projects': [
              {'name': 'equaxis', 'path': 'C:/work/equaxis'},
            ],
          },
          {
            'nodeId': 'mac-2',
            'name': 'Mac Studio',
            'platform': 'darwin',
            'online': true,
            'projects': [
              {'name': 'mac-proj', 'path': '/Users/dev/mac-proj'},
            ],
          },
        ],
        'offlineQueue': [],
      });
      await tester.pump();
      await tester.pump();

      expect(ctrl.activeNodeId, 'mac-2');
      final listMac2 = transport.sentFrames.lastWhere(
        (f) => f['action'] == 'list_files' && f['nodeId'] == 'mac-2',
      );
      transport.emitFrame({
        'type': 'cmd_result',
        'cmdId': listMac2['cmdId'],
        'nodeId': 'mac-2',
        'action': 'list_files',
        'ok': true,
        'data': {
          'ok': true,
          'root': '/Users/dev/mac-proj',
          'dirPath': '',
          'nodes': [
            {'name': 'mac_only.swift', 'relPath': 'mac_only.swift', 'kind': 'file', 'size': 42},
          ],
        },
      });
      await tester.pump();
      await tester.pump();
      expect(find.text('mac_only.swift'), findsOneWidget);
    });
  });

  group('零 WebRTC 空壳残留检查', () {
    test('mobile/lib 中已彻底移除空壳 WebRTC 文件与死代码符号', () {
      expect(File('lib/transport/rtc_channel.dart').existsSync(), isFalse);
      expect(File('test/rtc_channel_test.dart').existsSync(), isFalse);

      final forbiddenPatterns = [
        RegExp(r'PaRtcChannel'),
        RegExp(r'rtc_channel\.dart'),
        RegExp(r'\brtcEnabled\b'),
        RegExp(r'\bsetRtcEnabled\b'),
        RegExp(r'_kRtcEnabled'),
        RegExp(r'rtc_signal'),
        RegExp(r'WebRTC', caseSensitive: false),
      ];

      final libDir = Directory('lib');
      final dartFiles = libDir
          .listSync(recursive: true)
          .whereType<File>()
          .where((f) => f.path.endsWith('.dart'))
          .toList();
      expect(dartFiles, isNotEmpty);

      for (final file in dartFiles) {
        final content = file.readAsStringSync();
        for (final pattern in forbiddenPatterns) {
          expect(
            pattern.hasMatch(content),
            isFalse,
            reason: '发现残留 WebRTC 引用 ${pattern.pattern} 于 ${file.path}',
          );
        }
      }
    });
  });
}
