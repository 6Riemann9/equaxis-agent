import { isImeComposingKeyEvent, type ImeKeyEventLike } from "../../lib/useImeSafeEnter";

export interface ComposerKeyEventLike extends ImeKeyEventLike {
  selectionStart?: number | null;
  selectionEnd?: number | null;
  currentTarget?: {
    selectionStart?: number | null;
    selectionEnd?: number | null;
  } | null;
}

export interface ComposerPopupMenuInput<T = unknown> {
  open: boolean;
  items: readonly T[];
  selectedIdx: number;
  blockEmptyEnter?: boolean;
  setSelectedIdx: (updater: (prevIdx: number) => number) => void;
  onSelect: (item: T) => void;
  onClose: () => void;
}

export type ComposerKeyDownAction =
  | "ime-ignored"
  | "popup-escape"
  | "popup-nav"
  | "popup-select"
  | "popup-loading-enter"
  | "shift-enter-newline"
  | "backspace-token"
  | "ime-enter"
  | "passthrough";

/**
 * 统一处理 `@` / `/` 补全浮层开启时的键盘交互：
 * - 优先识别 IME 组合输入态，避免中文选词回车误选候选或误提交；
 * - Shift+Enter 始终保留换行语义并关闭候选菜单，不触发候选确认也不阻断原生换行；
 * - Tab / Enter（无修饰键）确认当前高亮候选且不冒泡到发送链路。
 */
export function handleComposerPopupKeyDown<T>(
  e: ComposerKeyEventLike,
  menu: ComposerPopupMenuInput<T>,
  options?: { isComposing?: boolean }
): "handled" | "shift-enter" | "unhandled" {
  if (!menu.open) return "unhandled";
  if (options?.isComposing || isImeComposingKeyEvent(e)) {
    return "unhandled";
  }

  if (e.key === "Escape") {
    e.preventDefault?.();
    e.stopPropagation?.();
    menu.onClose();
    return "handled";
  }

  if (e.key === "Enter" && e.shiftKey) {
    menu.onClose();
    return "shift-enter";
  }

  if (e.key === "Tab" && e.shiftKey) {
    return "unhandled";
  }

  const hasUnwantedModifier = Boolean(e.ctrlKey || e.metaKey || e.altKey);
  if ((e.key === "Enter" || e.key === "Tab") && !hasUnwantedModifier && menu.items.length === 0) {
    if (!menu.blockEmptyEnter) return "unhandled";
    e.preventDefault?.();
    return "handled";
  }

  if (menu.items.length === 0) return "unhandled";

  if (e.key === "ArrowDown" || e.key === "ArrowUp") {
    e.preventDefault?.();
    const delta = e.key === "ArrowDown" ? 1 : -1;
    menu.setSelectedIdx((idx) => (idx + delta + menu.items.length) % menu.items.length);
    return "handled";
  }

  if ((e.key === "Enter" || e.key === "Tab") && !hasUnwantedModifier) {
    e.preventDefault?.();
    const normalizedIdx = Math.max(0, Math.min(menu.selectedIdx, menu.items.length - 1));
    const chosen = menu.items[normalizedIdx];
    if (chosen) menu.onSelect(chosen);
    return "handled";
  }

  return "unhandled";
}

/**
 * 编排 Composer 主输入框按键分发（IME 防护 -> 补全弹层 -> 退格删胶囊 -> IME 安全提交）。
 */
export function dispatchComposerKeyDown(params: {
  event: ComposerKeyEventLike;
  isComposing?: boolean;
  atMenu?: ComposerPopupMenuInput<any>;
  slashMenu?: ComposerPopupMenuInput<any>;
  inlineTokensCount?: number;
  onRemoveLastInlineToken?: () => void;
  onImeKeyDown?: (e: ComposerKeyEventLike) => void;
}): ComposerKeyDownAction {
  const {
    event: e,
    isComposing = false,
    atMenu,
    slashMenu,
    inlineTokensCount = 0,
    onRemoveLastInlineToken,
    onImeKeyDown
  } = params;

  if (isComposing || isImeComposingKeyEvent(e)) {
    return "ime-ignored";
  }

  for (const menu of [atMenu, slashMenu]) {
    if (!menu?.open) continue;
    const outcome = handleComposerPopupKeyDown(e, menu, {
      isComposing
    });
    if (outcome === "shift-enter") {
      return "shift-enter-newline";
    }
    if (outcome === "handled") {
      if (e.key === "Escape") return "popup-escape";
      if (e.key === "ArrowDown" || e.key === "ArrowUp") return "popup-nav";
      if (menu.items.length === 0) return "popup-loading-enter";
      return "popup-select";
    }
  }

  if (e.key === "Enter" && e.shiftKey) {
    return "shift-enter-newline";
  }

  const selStart = e.currentTarget?.selectionStart ?? e.selectionStart;
  const selEnd = e.currentTarget?.selectionEnd ?? e.selectionEnd;
  if (
    e.key === "Backspace" &&
    !atMenu?.open &&
    !slashMenu?.open &&
    inlineTokensCount > 0 &&
    selStart === 0 &&
    selEnd === 0
  ) {
    e.preventDefault?.();
    onRemoveLastInlineToken?.();
    return "backspace-token";
  }

  onImeKeyDown?.(e);
  if (e.key === "Enter" && !e.shiftKey) {
    return "ime-enter";
  }
  return "passthrough";
}

export interface TextareaRangeEdit {
  nextDraft: string;
  cursor: number;
  replaceStart: number;
  replaceEnd: number;
  insertedText: string;
}

/**
 * 清理行内 `/命令` 触发区间时保留换行语义并算出精确光标位置，避免光标跳至文本末尾。
 */
export function computeTriggerSpliceResult(
  draft: string,
  start: number,
  end: number
): TextareaRangeEdit {
  const len = draft.length;
  const replaceStart = Math.max(0, Math.min(len, start));
  const replaceEnd = Math.max(replaceStart, Math.min(len, end));
  const before = draft.slice(0, replaceStart).replace(/[ \t]+$/, "");
  const after = draft.slice(replaceEnd).replace(/^[ \t]+/, "");
  const hasTrailingNewline = before.endsWith("\n") || before.endsWith("\r");
  const hasLeadingNewline = after.startsWith("\n") || after.startsWith("\r");

  if (before.length === 0) {
    return { nextDraft: after, cursor: 0, replaceStart: 0, replaceEnd: len - after.length, insertedText: "" };
  }
  if (after.length === 0 || hasTrailingNewline || hasLeadingNewline) {
    return {
      nextDraft: `${before}${after}`,
      cursor: before.length,
      replaceStart: before.length,
      replaceEnd: len - after.length,
      insertedText: ""
    };
  }
  return {
    nextDraft: `${before} ${after}`,
    cursor: before.length + 1,
    replaceStart: before.length,
    replaceEnd: len - after.length,
    insertedText: " "
  };
}

/**
 * 计算文本中段/中文/多行/非空选区替换场景下插入 `@relPath` 引用后的文本与紧随其后的光标索引。
 */
export function computeMentionInsertResult(params: {
  draft: string;
  triggerStart: number;
  triggerEnd: number;
  relPath: string;
  selectionStart?: number | null;
  selectionEnd?: number | null;
}): TextareaRangeEdit {
  const { draft, triggerStart, triggerEnd, relPath, selectionStart, selectionEnd } = params;
  const len = draft.length;
  const tStart = Math.max(0, Math.min(len, triggerStart));
  const tEnd = Math.max(tStart, Math.min(len, triggerEnd));

  let replaceStart = tStart;
  let replaceEnd = tEnd;
  if (selectionStart != null && selectionEnd != null) {
    const sStart = Math.max(0, Math.min(len, Math.min(selectionStart, selectionEnd)));
    const sEnd = Math.max(sStart, Math.min(len, Math.max(selectionStart, selectionEnd)));
    if (sEnd > sStart) {
      if (sStart <= tEnd && sEnd >= tStart) {
        replaceStart = Math.min(tStart, sStart);
        replaceEnd = Math.max(tEnd, sEnd);
      } else {
        replaceStart = sStart;
        replaceEnd = sEnd;
      }
    }
  }

  const cleanPath = relPath.trim().replace(/^@+/, "");
  if (!cleanPath) {
    return {
      nextDraft: draft,
      cursor: replaceEnd,
      replaceStart,
      replaceEnd,
      insertedText: draft.slice(replaceStart, replaceEnd)
    };
  }

  const before = draft.slice(0, replaceStart);
  const after = draft.slice(replaceEnd);
  const needsLeadingSpace = before.length > 0 && !/[\s(（【[]$/.test(before);
  const mentionCore = `${needsLeadingSpace ? " " : ""}@${cleanPath}`;
  const hasTrailingHorizontalSpace = /^[ \t]/.test(after);
  const insertedText = hasTrailingHorizontalSpace ? mentionCore : `${mentionCore} `;
  const nextDraft = `${before}${insertedText}${after}`;
  const cursor = replaceStart + mentionCore.length + 1;

  return {
    nextDraft,
    cursor,
    replaceStart,
    replaceEnd,
    insertedText
  };
}

/**
 * 在当前选区（或光标位置）插入独立文本并把光标定位到插入文本之后。
 */
export function insertTextAtSelectionInDraft(params: {
  draft: string;
  text: string;
  selectionStart?: number | null;
  selectionEnd?: number | null;
}): TextareaRangeEdit {
  const { draft, text, selectionStart, selectionEnd } = params;
  const len = draft.length;
  const rawStart = selectionStart ?? len;
  const rawEnd = selectionEnd ?? rawStart;
  const replaceStart = Math.max(0, Math.min(len, Math.min(rawStart, rawEnd)));
  const replaceEnd = Math.max(replaceStart, Math.min(len, Math.max(rawStart, rawEnd)));
  const nextDraft = `${draft.slice(0, replaceStart)}${text}${draft.slice(replaceEnd)}`;
  return {
    nextDraft,
    cursor: replaceStart + text.length,
    replaceStart,
    replaceEnd,
    insertedText: text
  };
}

export interface TextareaRangeApplyOptions {
  updateDraft: (nextDraft: string) => void;
  detectTriggers?: (nextDraft: string, cursor: number) => void;
  beginProgrammaticEdit?: () => void;
  endProgrammaticEdit?: () => void;
  execInsertText?: (text: string) => boolean;
  scheduleFrame?: (fn: () => void) => void;
}

/**
 * 将区间文本修改应用到 `<textarea>`（优先保留浏览器原生撤销栈）并精确恢复焦点与选区光标。
 */
export function applyTextareaRangeEdit(
  el: HTMLTextAreaElement | null | undefined,
  edit: TextareaRangeEdit,
  options: TextareaRangeApplyOptions
): void {
  const schedule =
    options.scheduleFrame ??
    ((fn: () => void) => {
      if (typeof window !== "undefined" && typeof window.requestAnimationFrame === "function") {
        window.requestAnimationFrame(fn);
      } else {
        fn();
      }
    });

  const canExecCommand =
    Boolean(el) &&
    (typeof options.execInsertText === "function" ||
      (typeof document !== "undefined" && typeof document.execCommand === "function"));

  if (el && edit.insertedText.length > 0 && canExecCommand) {
    el.focus();
    el.setSelectionRange(edit.replaceStart, edit.replaceEnd);
    options.beginProgrammaticEdit?.();
    let applied = false;
    try {
      applied = options.execInsertText
        ? options.execInsertText(edit.insertedText)
        : document.execCommand("insertText", false, edit.insertedText);
    } catch {
      // catch-ok: 部分受限环境禁用 execCommand，降级为受控状态赋值与显式选区恢复
      applied = false;
    } finally {
      options.endProgrammaticEdit?.();
    }
    if (applied && el.value === edit.nextDraft) {
      el.setSelectionRange(edit.cursor, edit.cursor);
      schedule(() => {
        el.focus();
        el.setSelectionRange(edit.cursor, edit.cursor);
      });
      return;
    }
  }

  options.updateDraft(edit.nextDraft);
  options.detectTriggers?.(edit.nextDraft, edit.cursor);
  schedule(() => {
    if (!el) return;
    el.focus();
    el.setSelectionRange(edit.cursor, edit.cursor);
  });
}

export interface ClipboardDataLike {
  items?: ArrayLike<{
    kind?: string;
    type?: string;
    getAsFile?: () => File | null;
  }> | null;
  files?: ArrayLike<File> | null;
  getData?: (format: string) => string;
}

export interface ClipboardPastePayload {
  images: File[];
  standaloneText: string | null;
  shouldPreventDefault: boolean;
}

const GENERIC_CLIPBOARD_IMAGE_NAME_RE =
  /^(?:image|clipboard|screenshot(?:[ _-]?\d[\d._ :-]*)?|pasted[_ -]?image(?:[_ -]?\d*)?|untitled)\.(?:png|jpe?g|gif|webp|bmp|svg|tiff?)$/i;
const IMAGE_PLACEHOLDER_TEXT_RE = /^\[(?:图片|image|img|截图|screenshot)\]$/i;
const MARKDOWN_ONLY_IMAGE_RE = /^!\[[^\]]*\]\([^)]+\)$/;
const STANDALONE_IMAGE_URL_RE =
  /^(?:data:image\/|blob:|https?:\/\/\S+\.(?:png|jpe?g|gif|webp|bmp|svg)(?:\?\S*)?)$/i;

const BASIC_HTML_ENTITIES: Record<string, string> = {
  "&nbsp;": " ",
  "&amp;": "&",
  "&lt;": "<",
  "&gt;": ">",
  "&quot;": '"',
  "&#39;": "'",
};

function decodeBasicHtmlEntities(input: string): string {
  return input.replace(
    /&(?:nbsp|amp|lt|gt|quot|#39);/gi,
    (entity) => BASIC_HTML_ENTITIES[entity.toLowerCase()] ?? entity
  );
}

function extractImageAttrValuesFromHtml(html: string): Set<string> {
  const values = new Set<string>();
  const imgTagRe = /<img\b([^>]*)>/gi;
  let match: RegExpExecArray | null;
  while ((match = imgTagRe.exec(html)) !== null) {
    const attrs = match[1] ?? "";
    const attrRe = /\b(?:alt|title|src)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi;
    let attrMatch: RegExpExecArray | null;
    while ((attrMatch = attrRe.exec(attrs)) !== null) {
      const raw = decodeBasicHtmlEntities(attrMatch[1] ?? attrMatch[2] ?? attrMatch[3] ?? "").trim();
      if (raw) values.add(raw.toLowerCase());
    }
  }
  return values;
}

function hasNonImageTextInHtml(html: string): boolean {
  if (!html) return false;
  const stripped = decodeBasicHtmlEntities(
    html
      .replace(/<!--[\s\S]*?-->/g, " ")
      .replace(/<(head|style|script)\b[^>]*>[\s\S]*?<\/\1>/gi, " ")
      .replace(/<(img|meta|link)\b[^>]*\/?>/gi, " ")
      .replace(/<[^>]+>/g, " ")
  )
    .replace(/\uFFFC/g, " ")
    .trim();
  return stripped.length > 0;
}

function isFilenameOrPathDuplicate(line: string, imageNames: Set<string>): boolean {
  const normalized = line.trim().toLowerCase().replace(/^file:\/\/\/?/, "");
  if (!normalized) return false;
  if (imageNames.has(normalized)) return true;
  if (GENERIC_CLIPBOARD_IMAGE_NAME_RE.test(normalized)) return true;
  const segments = normalized.split(/[/\\]+/).filter(Boolean);
  const basename = segments[segments.length - 1] ?? "";
  const looksLikePath = normalized.includes("/") || normalized.includes("\\");
  if (looksLikePath && basename && (imageNames.has(basename) || GENERIC_CLIPBOARD_IMAGE_NAME_RE.test(basename))) {
    return true;
  }
  return false;
}

function isRedundantClipboardText(trimmed: string, images: readonly File[], htmlText: string): boolean {
  const imageNames = new Set(
    images
      .map((img) => img.name?.trim().toLowerCase())
      .filter((name): name is string => Boolean(name))
  );

  const lines = trimmed
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines.length > 0 && lines.length <= Math.max(images.length, 1)) {
    if (lines.every((line) => isFilenameOrPathDuplicate(line, imageNames))) {
      return true;
    }
  }

  const hasImgHtml = /<img\b/i.test(htmlText);
  if (hasImgHtml && !hasNonImageTextInHtml(htmlText)) {
    const attrValues = extractImageAttrValuesFromHtml(htmlText);
    const lower = trimmed.toLowerCase();
    if (
      attrValues.has(lower) ||
      IMAGE_PLACEHOLDER_TEXT_RE.test(trimmed) ||
      MARKDOWN_ONLY_IMAGE_RE.test(trimmed) ||
      STANDALONE_IMAGE_URL_RE.test(trimmed)
    ) {
      return true;
    }
  }

  return false;
}

/**
 * 解析剪贴板混合载荷：
 * - 无图片：走浏览器原生文本粘贴（shouldPreventDefault=false）；
 * - 有图片 + 独立正文：保留图片附件且保留独立正文（剔除 `\uFFFC` 占位符）；
 * - 有图片 + 仅冗余文件名/占位描述/纯 `<img>` HTML alt 文本：仅贴入图片，避免污染输入框。
 */
export function extractClipboardPastePayload(
  clipboardData: ClipboardDataLike | null | undefined,
  isSupportedImage: (mime: string) => boolean
): ClipboardPastePayload {
  const images: File[] = [];
  const items = Array.from(clipboardData?.items ?? []);
  for (const item of items) {
    if (item.kind !== "file") continue;
    const f = item.getAsFile?.();
    const effectiveMime = item.type || f?.type || "";
    if (f && isSupportedImage(effectiveMime)) {
      images.push(f);
    }
  }

  if (images.length === 0) {
    const files = Array.from(clipboardData?.files ?? []);
    for (const f of files) {
      if (isSupportedImage(f.type || "")) {
        images.push(f);
      }
    }
  }

  if (images.length === 0) {
    return { images: [], standaloneText: null, shouldPreventDefault: false };
  }

  let rawPlain = "";
  let rawHtml = "";
  try {
    rawPlain = clipboardData?.getData?.("text/plain") ?? "";
    rawHtml = clipboardData?.getData?.("text/html") ?? "";
  } catch {
    // catch-ok: 测试替身或受限剪贴板未实现 getData 时按纯图片处理
    rawPlain = "";
    rawHtml = "";
  }

  const hadObjReplacement = rawPlain.includes("\uFFFC");
  const cleanedText = hadObjReplacement
    ? rawPlain.replace(/\uFFFC/g, "").replace(/\n{3,}/g, "\n\n").trim()
    : rawPlain;
  const trimmed = cleanedText.trim();
  if (!trimmed || isRedundantClipboardText(trimmed, images, rawHtml)) {
    return { images, standaloneText: null, shouldPreventDefault: true };
  }

  return {
    images,
    standaloneText: cleanedText,
    shouldPreventDefault: true
  };
}

/**
 * 构建受控输入框编程式编辑标记守卫，避免内部插入替换误触发快捷转胶囊或重复打开 @ 菜单。
 */
export function buildProgrammaticEditGuards(
  suppressQuickTokenRef: { current: boolean },
  suppressTriggerDetectRef?: { current: boolean }
): Pick<TextareaRangeApplyOptions, "beginProgrammaticEdit" | "endProgrammaticEdit"> {
  return {
    beginProgrammaticEdit: () => {
      suppressQuickTokenRef.current = true;
      if (suppressTriggerDetectRef) suppressTriggerDetectRef.current = true;
    },
    endProgrammaticEdit: () => {
      suppressQuickTokenRef.current = false;
      if (suppressTriggerDetectRef) suppressTriggerDetectRef.current = false;
    }
  };
}

/**
 * 统一执行 Composer 粘贴处理：纯文本透传原生；有图片时附加图片并按需在光标处保留独立正文。
 */
export function applyComposerClipboardPaste(params: {
  clipboardData: ClipboardDataLike | null | undefined;
  preventDefault: () => void;
  isSupportedImage: (mime: string) => boolean;
  ingestFiles: (files: File[]) => void;
  el: HTMLTextAreaElement | null | undefined;
  draft: string;
  updateDraft: (nextDraft: string) => void;
  detectTriggers: (nextDraft: string, cursor: number) => void;
  suppressQuickTokenRef: { current: boolean };
}): boolean {
  const payload = extractClipboardPastePayload(params.clipboardData, params.isSupportedImage);
  if (!payload.shouldPreventDefault) return false;
  params.preventDefault();
  if (payload.images.length > 0) {
    params.ingestFiles(payload.images);
  }
  if (payload.standaloneText) {
    const edit = insertTextAtSelectionInDraft({
      draft: params.draft,
      text: payload.standaloneText,
      selectionStart: params.el?.selectionStart ?? params.draft.length,
      selectionEnd: params.el?.selectionEnd ?? params.draft.length
    });
    applyTextareaRangeEdit(params.el, edit, {
      updateDraft: params.updateDraft,
      detectTriggers: params.detectTriggers,
      ...buildProgrammaticEditGuards(params.suppressQuickTokenRef)
    });
  }
  return true;
}

/** 弹层按 Escape 收起后将焦点归还给有效触发按钮（若缺失则回退至输入框） */
export function restoreFocusAfterMenuEscape(
  trigger: HTMLElement | null,
  container: HTMLElement | null,
  textarea: HTMLTextAreaElement | null,
  focusTextarea: () => void
): void {
  if (trigger && trigger.isConnected && container?.contains(trigger) && trigger !== textarea) {
    trigger.focus({ preventScroll: true });
    return;
  }
  focusTextarea();
}
