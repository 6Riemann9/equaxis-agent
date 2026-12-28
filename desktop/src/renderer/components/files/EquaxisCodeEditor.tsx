/**
 * Equaxis 嵌入式 CodeMirror 6 源码编辑器组件。
 *
 * 架构原则：
 * - 以 CM6 自身的不可变 `EditorState` 为编辑期实时唯一真相源（非受控模式），避免每次击键触发整棵 React / Zustand 重渲染；
 * - 通过防抖同步 + 暴露命令式 `flushDraft()` / `getCursorLine()` / `openSearch()` / `jumpToLine()`，
 *   确保保存、自动保存、外部 IDE 行号跳转与切换工作区时零丢字；
 * - 通过 `Compartment` 热切换三品牌主题、折行、Tab 缩进宽度、只读模式与异步语言包，不销毁视图与撤销栈；
 * - SSR 阶段安全渲染静态只读占位，不访问 DOM 也不渲染裸 `<textarea>`。
 */

import React, { useEffect, useImperativeHandle, useRef } from "react";
import { closeBrackets, closeBracketsKeymap } from "@codemirror/autocomplete";
import { defaultKeymap, history, historyKeymap, indentWithTab } from "@codemirror/commands";
import { bracketMatching, foldGutter, foldKeymap, indentUnit } from "@codemirror/language";
import { highlightSelectionMatches, openSearchPanel, search, searchKeymap } from "@codemirror/search";
import { Annotation, Compartment, EditorState, StateEffect, StateField, type Extension } from "@codemirror/state";
import {
  Decoration,
  type DecorationSet,
  drawSelection,
  dropCursor,
  EditorView,
  highlightActiveLine,
  highlightActiveLineGutter,
  keymap,
  type KeyBinding,
  lineNumbers
} from "@codemirror/view";
import type { BrandThemeId } from "@shared/protocol";
import {
  buildCursorLineQuote,
  buildEditorSelectionQuote,
  type EditorSelectionQuote
} from "./EditorSelectionActions";
import { loadCm6LanguageExtension } from "./cm6-languages";
import { getCm6BrandThemeExtension } from "./cm6-theme";

const DRAFT_SYNC_DEBOUNCE_MS = 180;

/** 从 CM6 EditorState 解析待引用代码片段：优先使用当前非空选区，无选区时回退捕获光标所在行 `path:L<n>` */
export function resolveEditorQuoteFromState(
  state: EditorState,
  filePath: string,
  lang?: string
): EditorSelectionQuote | null {
  const fullText = state.doc.toString();
  const main = state.selection.main;
  if (!main.empty) {
    const selQuote = buildEditorSelectionQuote({
      fullText,
      selectionStart: main.from,
      selectionEnd: main.to,
      filePath,
      lang
    });
    if (selQuote) return selQuote;
  }
  const lineObj = state.doc.lineAt(main.head);
  return buildCursorLineQuote({
    fullText,
    line: lineObj.number,
    filePath,
    lang
  });
}

/** 构造编辑器核心快捷键绑定（Mod-s 保存、Mod-l 引用到对话含防地址栏抢焦、Mod-e 旁路提问） */
export function createEquaxisEditorKeymapBindings(params: {
  getCallbacks: () => {
    filePath: string;
    displayPath?: string;
    lang?: string;
    readOnly: boolean;
    onSaveRequest: () => void;
    onQuoteSelection?: (quote: EditorSelectionQuote) => void;
    onSideAskSelection?: (quote: EditorSelectionQuote) => void;
  };
  flushPendingDraft: () => string;
  computeSelectionQuote: (view: EditorView) => EditorSelectionQuote | null;
}): KeyBinding[] {
  return [
    {
      key: "Mod-s",
      preventDefault: true,
      run: () => {
        const cb = params.getCallbacks();
        if (!cb.readOnly) {
          params.flushPendingDraft();
          cb.onSaveRequest();
        }
        return true;
      }
    },
    {
      key: "Mod-l",
      preventDefault: true,
      run: (view) => {
        const cb = params.getCallbacks();
        const quote = resolveEditorQuoteFromState(
          view.state,
          cb.displayPath || cb.filePath,
          cb.lang
        );
        if (!quote || !cb.onQuoteSelection) return false;
        cb.onQuoteSelection(quote);
        return true;
      }
    },
    {
      key: "Mod-e",
      run: (view) => {
        const cb = params.getCallbacks();
        const quote = params.computeSelectionQuote(view);
        if (!quote || !cb.onSideAskSelection) return false;
        cb.onSideAskSelection(quote);
        return true;
      }
    }
  ];
}

const setJumpHighlightLine = StateEffect.define<number | null>();
const externalDocSyncAnnotation = Annotation.define<boolean>();

const jumpHighlightField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(decos, tr) {
    let next = decos.map(tr.changes);
    for (const effect of tr.effects) {
      if (effect.is(setJumpHighlightLine)) {
        if (effect.value === null) {
          next = Decoration.none;
        } else {
          const clamped = Math.max(1, Math.min(effect.value, tr.state.doc.lines));
          const line = tr.state.doc.line(clamped);
          next = Decoration.set([
            Decoration.line({ class: "cm-equaxis-jump-line" }).range(line.from)
          ]);
        }
      }
    }
    return next;
  },
  provide: (field) => EditorView.decorations.from(field)
});

export interface EquaxisCodeEditorHandle {
  /** 立即把未防抖落盘的文档文本刷入外部 Draft 存储，返回最新文档全文。 */
  flushDraft: () => string;
  /** 取消未落盘的防抖回写并抑制卸载时误复活（用于从磁盘重载/显式放弃草稿）。 */
  discardPendingDraft: () => void;
  /** 获取当前编辑器文档全文。 */
  getDocText: () => string;
  /** 获取当前主光标所在 1-based 行号与列号。 */
  getCursorPosition: () => { line: number; column: number };
  /** 展开 CM6 原生搜索/替换面板。 */
  openSearch: () => void;
  /** 居中滚动并短暂高亮指定 1-based 行号。 */
  jumpToLine: (line: number) => void;
  /** 聚焦编辑器。 */
  focus: () => void;
}

export interface EquaxisCodeEditorProps {
  /** 当前文档唯一键（切换文件或重载时变化，用于隔离不同文件的 Undo 历史） */
  docKey: string;
  /** 文件相对路径（用于语言探测与回写草稿键） */
  filePath: string;
  /** 归属工作区路径（用于防止切换工作区卸载时将旧草稿串写至新工作区） */
  workspaceCwd?: string;
  /** 引用到对话时展示的路径（跨工作区文件优先使用绝对路径） */
  displayPath?: string;
  /** 语言提示（用于引用代码块围栏） */
  lang?: string;
  /** 初始/外部同步文档内容 */
  value: string;
  /** 显式外部重载世代号（即便磁盘内容与上次同步一致也强制复位 CM6 文档并取消防抖） */
  syncEpoch?: number;
  brandTheme: BrandThemeId;
  wordWrap: boolean;
  tabSize: 2 | 4;
  readOnly: boolean;
  targetLine?: number | null;
  jumpEpoch?: number;
  onDraftChange: (filePath: string, nextValue: string, workspaceCwd?: string) => void;
  onDirtyTransition?: () => void;
  onDocMetricsChange?: (metrics: { lineCount: number; charCount: number }) => void;
  onSaveRequest: () => void;
  onSelectionChange?: (
    quote: EditorSelectionQuote | null,
    anchorCoords?: { left: number; top: number } | null
  ) => void;
  onQuoteSelection?: (quote: EditorSelectionQuote) => void;
  onSideAskSelection?: (quote: EditorSelectionQuote) => void;
  onContextMenuOpen?: (pos: { left: number; top: number }, quote: EditorSelectionQuote | null) => void;
}

export const EquaxisCodeEditor = React.forwardRef<EquaxisCodeEditorHandle, EquaxisCodeEditorProps>(
  function EquaxisCodeEditor(props, ref) {
    const {
      docKey,
      filePath,
      workspaceCwd,
      displayPath,
      lang,
      value,
      syncEpoch = 0,
      brandTheme,
      wordWrap,
      tabSize,
      readOnly,
      targetLine,
      jumpEpoch,
      onDraftChange,
      onDirtyTransition,
      onDocMetricsChange,
      onSaveRequest,
      onSelectionChange,
      onQuoteSelection,
      onSideAskSelection,
      onContextMenuOpen
    } = props;

    const hostRef = useRef<HTMLDivElement>(null);
    const viewRef = useRef<EditorView | null>(null);
    const lastSyncedDocRef = useRef<string>(value);
    const lastDocKeyRef = useRef<string>(docKey);
    const lastSyncEpochRef = useRef<number>(syncEpoch);
    const activeFilePathRef = useRef<string>(filePath);
    const activeWorkspaceCwdRef = useRef<string | undefined>(workspaceCwd);
    const activeReadOnlyRef = useRef<boolean>(readOnly);
    const suppressNextFlushRef = useRef<boolean>(false);
    const pendingSyncTimerRef = useRef<number | null>(null);
    const jumpClearTimerRef = useRef<number | null>(null);

    const themeCompartmentRef = useRef(new Compartment());
    const wrapCompartmentRef = useRef(new Compartment());
    const tabCompartmentRef = useRef(new Compartment());
    const readOnlyCompartmentRef = useRef(new Compartment());
    const langCompartmentRef = useRef(new Compartment());

    // 用 ref 保存最新回调，避免回调变更导致重建 EditorView
    const callbacksRef = useRef({
      filePath,
      displayPath,
      lang,
      readOnly,
      onDraftChange,
      onDirtyTransition,
      onDocMetricsChange,
      onSaveRequest,
      onSelectionChange,
      onQuoteSelection,
      onSideAskSelection,
      onContextMenuOpen
    });
    callbacksRef.current = {
      filePath,
      displayPath,
      lang,
      readOnly,
      onDraftChange,
      onDirtyTransition,
      onDocMetricsChange,
      onSaveRequest,
      onSelectionChange,
      onQuoteSelection,
      onSideAskSelection,
      onContextMenuOpen
    };

    // 绑定到当前文档世代的草稿回写回调：在切文件 flush 完成之前绝不被新文件的回调覆盖（防 180ms 防抖丢稿）
    const activeDraftCallbackRef = useRef(onDraftChange);
    if (docKey === lastDocKeyRef.current) {
      activeDraftCallbackRef.current = onDraftChange;
    }

    const discardPendingDraft = (): void => {
      if (pendingSyncTimerRef.current !== null) {
        window.clearTimeout(pendingSyncTimerRef.current);
        pendingSyncTimerRef.current = null;
      }
      suppressNextFlushRef.current = true;
      const view = viewRef.current;
      if (view) {
        lastSyncedDocRef.current = view.state.doc.toString();
      }
    };

    const flushPendingDraft = (): string => {
      if (pendingSyncTimerRef.current !== null) {
        window.clearTimeout(pendingSyncTimerRef.current);
        pendingSyncTimerRef.current = null;
      }
      const view = viewRef.current;
      if (!view) return lastSyncedDocRef.current;
      const text = view.state.doc.toString();
      if (suppressNextFlushRef.current) {
        return text;
      }
      const boundPath = activeFilePathRef.current;
      const boundCwd = activeWorkspaceCwdRef.current;
      if (!activeReadOnlyRef.current && boundPath && text !== lastSyncedDocRef.current) {
        lastSyncedDocRef.current = text;
        activeDraftCallbackRef.current(boundPath, text, boundCwd);
      }
      return text;
    };

    const computeSelectionQuote = (view: EditorView): EditorSelectionQuote | null => {
      const main = view.state.selection.main;
      if (main.empty) return null;
      return buildEditorSelectionQuote({
        fullText: view.state.doc.toString(),
        selectionStart: main.from,
        selectionEnd: main.to,
        filePath: callbacksRef.current.displayPath || callbacksRef.current.filePath,
        lang: callbacksRef.current.lang
      });
    };

    const jumpToLineInternal = (view: EditorView, lineNo: number) => {
      if (!Number.isFinite(lineNo) || lineNo < 1) return;
      const clamped = Math.max(1, Math.min(Math.floor(lineNo), view.state.doc.lines));
      const lineObj = view.state.doc.line(clamped);
      view.dispatch({
        selection: { anchor: lineObj.from },
        effects: [
          EditorView.scrollIntoView(lineObj.from, { y: "center" }),
          setJumpHighlightLine.of(clamped)
        ]
      });
      if (jumpClearTimerRef.current !== null) {
        window.clearTimeout(jumpClearTimerRef.current);
      }
      jumpClearTimerRef.current = window.setTimeout(() => {
        if (viewRef.current === view) {
          view.dispatch({ effects: setJumpHighlightLine.of(null) });
        }
      }, 1500);
    };

    useImperativeHandle(ref, () => ({
      flushDraft: flushPendingDraft,
      discardPendingDraft,
      getDocText: () => viewRef.current?.state.doc.toString() ?? lastSyncedDocRef.current,
      getCursorPosition: () => {
        const view = viewRef.current;
        if (!view) return { line: 1, column: 1 };
        const head = view.state.selection.main.head;
        const lineObj = view.state.doc.lineAt(head);
        return { line: lineObj.number, column: head - lineObj.from + 1 };
      },
      openSearch: () => {
        const view = viewRef.current;
        if (view) {
          openSearchPanel(view);
          view.focus();
        }
      },
      jumpToLine: (line: number) => {
        const view = viewRef.current;
        if (view) jumpToLineInternal(view, line);
      },
      focus: () => {
        viewRef.current?.focus();
      }
    }));

    const buildExtensions = (): Extension[] => [
      lineNumbers(),
      highlightActiveLineGutter(),
      foldGutter(),
      history(),
      drawSelection(),
      dropCursor(),
      EditorState.allowMultipleSelections.of(true),
      bracketMatching(),
      closeBrackets(),
      highlightActiveLine(),
      highlightSelectionMatches(),
      search({ top: true }),
      jumpHighlightField,
      keymap.of([
        ...createEquaxisEditorKeymapBindings({
          getCallbacks: () => callbacksRef.current,
          flushPendingDraft,
          computeSelectionQuote
        }),
        ...closeBracketsKeymap,
        ...defaultKeymap,
        ...searchKeymap,
        ...historyKeymap,
        ...foldKeymap,
        indentWithTab
      ]),
      themeCompartmentRef.current.of(getCm6BrandThemeExtension(brandTheme)),
      wrapCompartmentRef.current.of(wordWrap ? EditorView.lineWrapping : []),
      tabCompartmentRef.current.of([
        EditorState.tabSize.of(tabSize),
        indentUnit.of(" ".repeat(tabSize))
      ]),
      readOnlyCompartmentRef.current.of([
        EditorState.readOnly.of(readOnly),
        EditorView.editable.of(!readOnly)
      ]),
      langCompartmentRef.current.of([]),
      EditorView.updateListener.of((update) => {
        const isExternalSync = update.transactions.some((tr) =>
          Boolean(tr.annotation(externalDocSyncAnnotation))
        );
        if (update.docChanged && !isExternalSync && !callbacksRef.current.readOnly) {
          suppressNextFlushRef.current = false;
          callbacksRef.current.onDirtyTransition?.();
          callbacksRef.current.onDocMetricsChange?.({
            lineCount: update.state.doc.lines,
            charCount: update.state.doc.length
          });
          if (pendingSyncTimerRef.current !== null) {
            window.clearTimeout(pendingSyncTimerRef.current);
          }
          const boundDocKey = lastDocKeyRef.current;
          const boundPath = activeFilePathRef.current;
          const boundCwd = activeWorkspaceCwdRef.current;
          pendingSyncTimerRef.current = window.setTimeout(() => {
            pendingSyncTimerRef.current = null;
            if (
              viewRef.current === update.view &&
              lastDocKeyRef.current === boundDocKey &&
              !suppressNextFlushRef.current
            ) {
              const nextText = update.view.state.doc.toString();
              if (boundPath && nextText !== lastSyncedDocRef.current) {
                lastSyncedDocRef.current = nextText;
                activeDraftCallbackRef.current(boundPath, nextText, boundCwd);
              }
            }
          }, DRAFT_SYNC_DEBOUNCE_MS);
        }
        if (update.selectionSet || update.docChanged) {
          const quote = computeSelectionQuote(update.view);
          if (!quote) {
            callbacksRef.current.onSelectionChange?.(null, null);
          } else {
            const main = update.state.selection.main;
            const coords = update.view.coordsAtPos(main.to) ?? update.view.coordsAtPos(main.from);
            callbacksRef.current.onSelectionChange?.(
              quote,
              coords ? { left: coords.left, top: coords.top - 42 } : null
            );
          }
        }
      }),
      EditorView.domEventHandlers({
        contextmenu: (event, view) => {
          if (event.shiftKey) return false;
          if (!callbacksRef.current.onContextMenuOpen) return false;
          event.preventDefault();
          const quote = computeSelectionQuote(view);
          callbacksRef.current.onContextMenuOpen(
            { left: event.clientX, top: event.clientY },
            quote
          );
          return true;
        }
      })
    ];

    // 挂载并生命周期托管 EditorView
    useEffect(() => {
      const host = hostRef.current;
      if (!host) return;
      const state = EditorState.create({
        doc: value,
        extensions: buildExtensions()
      });
      const view = new EditorView({ state, parent: host });
      viewRef.current = view;
      lastSyncedDocRef.current = value;
      lastDocKeyRef.current = docKey;
      lastSyncEpochRef.current = syncEpoch;
      activeFilePathRef.current = filePath;
      activeWorkspaceCwdRef.current = workspaceCwd;
      activeReadOnlyRef.current = readOnly;
      suppressNextFlushRef.current = false;
      callbacksRef.current.onDocMetricsChange?.({
        lineCount: state.doc.lines,
        charCount: state.doc.length
      });

      if (typeof targetLine === "number" && targetLine > 1) {
        jumpToLineInternal(view, targetLine);
      }

      return () => {
        flushPendingDraft();
        if (jumpClearTimerRef.current !== null) {
          window.clearTimeout(jumpClearTimerRef.current);
          jumpClearTimerRef.current = null;
        }
        view.destroy();
        viewRef.current = null;
      };
      // 仅在宿主挂载时创建一次，文件切换通过下方 docKey effect 替换 EditorState（保留 Compartment 热切换）
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    // 切换文件（docKey 变更）时创建干净 EditorState 隔离 Undo 历史；同文件外部重置（重载/放弃修改）时同步文档
    useEffect(() => {
      const view = viewRef.current;
      if (!view) return;
      if (docKey !== lastDocKeyRef.current) {
        flushPendingDraft();
        lastDocKeyRef.current = docKey;
        lastSyncEpochRef.current = syncEpoch;
        activeFilePathRef.current = filePath;
        activeWorkspaceCwdRef.current = workspaceCwd;
        activeReadOnlyRef.current = readOnly;
        activeDraftCallbackRef.current = onDraftChange;
        suppressNextFlushRef.current = false;
        lastSyncedDocRef.current = value;
        const nextState = EditorState.create({
          doc: value,
          extensions: buildExtensions()
        });
        view.setState(nextState);
        callbacksRef.current.onDocMetricsChange?.({
          lineCount: nextState.doc.lines,
          charCount: nextState.doc.length
        });
        return;
      }
      const forceSync = syncEpoch !== lastSyncEpochRef.current;
      if (forceSync) {
        lastSyncEpochRef.current = syncEpoch;
        suppressNextFlushRef.current = false;
      }
      const currentDoc = view.state.doc.toString();
      if ((forceSync || value !== lastSyncedDocRef.current) && value !== currentDoc) {
        if (pendingSyncTimerRef.current !== null) {
          window.clearTimeout(pendingSyncTimerRef.current);
          pendingSyncTimerRef.current = null;
        }
        lastSyncedDocRef.current = value;
        view.dispatch({
          changes: { from: 0, to: currentDoc.length, insert: value },
          annotations: externalDocSyncAnnotation.of(true)
        });
        callbacksRef.current.onDocMetricsChange?.({
          lineCount: view.state.doc.lines,
          charCount: view.state.doc.length
        });
      } else if (forceSync) {
        if (pendingSyncTimerRef.current !== null) {
          window.clearTimeout(pendingSyncTimerRef.current);
          pendingSyncTimerRef.current = null;
        }
        lastSyncedDocRef.current = value;
      }
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [docKey, value, syncEpoch]);

    // 异步懒加载当前文件对应语言包并热注入 Compartment
    useEffect(() => {
      let cancelled = false;
      void loadCm6LanguageExtension(filePath).then((langExt) => {
        if (cancelled) return;
        const view = viewRef.current;
        if (!view) return;
        view.dispatch({
          effects: langCompartmentRef.current.reconfigure(langExt)
        });
      });
      return () => {
        cancelled = true;
      };
    }, [filePath, docKey]);

    // Compartment 热切换主题 / 折行 / Tab 宽度 / 只读态
    useEffect(() => {
      viewRef.current?.dispatch({
        effects: themeCompartmentRef.current.reconfigure(getCm6BrandThemeExtension(brandTheme))
      });
    }, [brandTheme]);

    useEffect(() => {
      viewRef.current?.dispatch({
        effects: wrapCompartmentRef.current.reconfigure(wordWrap ? EditorView.lineWrapping : [])
      });
    }, [wordWrap]);

    useEffect(() => {
      viewRef.current?.dispatch({
        effects: tabCompartmentRef.current.reconfigure([
          EditorState.tabSize.of(tabSize),
          indentUnit.of(" ".repeat(tabSize))
        ])
      });
    }, [tabSize]);

    useEffect(() => {
      activeReadOnlyRef.current = readOnly;
      viewRef.current?.dispatch({
        effects: readOnlyCompartmentRef.current.reconfigure([
          EditorState.readOnly.of(readOnly),
          EditorView.editable.of(!readOnly)
        ])
      });
    }, [readOnly]);

    // 外部点击文件行号链接时居中跳转并闪烁高亮
    useEffect(() => {
      const view = viewRef.current;
      if (!view || typeof targetLine !== "number" || targetLine < 1) return;
      jumpToLineInternal(view, targetLine);
    }, [targetLine, jumpEpoch, docKey]);

    return (
      <div
        ref={hostRef}
        data-testid="files-cm6-editor"
        data-readonly={readOnly ? "true" : "false"}
        data-file-path={filePath}
        className="h-full w-full min-h-0 min-w-0 flex-1 overflow-hidden bg-[var(--bg-input)]"
      />
    );
  }
);
