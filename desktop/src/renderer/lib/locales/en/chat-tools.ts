import type { zhChatTools } from "../zh/chat-tools";

/** Redacted HTML export, in-chat find, image diff, and lightbox English dictionary */
export const enChatTools = {
  // Session export
  "chatTools.exportHtml": "Export HTML (Redacted)",
  "chatTools.exportHtmlDone": "Exported redacted HTML",
  "chatTools.exportHtmlError": "HTML export failed",

  // In-chat Ctrl+F find
  "chatTools.findPlaceholder": "Find in messages, thinking, and tool output…",
  "chatTools.findCount": "{current} / {total}",
  "chatTools.findNoResults": "No results",
  "chatTools.findPrev": "Previous match",
  "chatTools.findNext": "Next match",
  "chatTools.findClose": "Close conversation search",
  "chatTools.findOpenLabel": "Find in conversation",
  "chatTools.thinkingFollow": "Follow",
  "chatTools.thinkingChars": "{count} chars",
  "chatTools.expandAllThinking": "Expand all thinking ({count})",
  "chatTools.collapseAllThinking": "Collapse thinking",
  "chatTools.thinkingAriaLabel": "Toggle thinking details",
  "chatTools.workedForLessThanSec": "Worked for <1s",
  "chatTools.workedForSeconds": "Worked for {seconds}s",
  "chatTools.workedForMinutes": "Worked for {minutes}m",
  "chatTools.workedStepSummary": "{steps} steps",
  "chatTools.workedStepToolSummary": "{steps} steps · {tools} tools",
  "chatTools.workingInProgress": "Working…",
  "chatTools.toggleWorkLog": "Toggle thinking and tool work log",
  "chatTools.workCmdOne": "Ran 1 command",
  "chatTools.workCmdMany": "Ran {count} commands",
  "chatTools.workEditOne": "edited 1 file",
  "chatTools.workEditMany": "edited {count} files",
  "chatTools.workCreateOne": "created 1 file",
  "chatTools.workCreateMany": "created {count} files",
  "chatTools.workFailedCount": "{count} failed",
  "chatTools.workJoiner": ", ",
  "chatTools.workCountAria": "Diff stats +{added} -{removed}",

  // Image Lightbox
  "chatTools.lightboxTitle": "Image Preview",
  "chatTools.lightboxZoomIn": "Zoom in",
  "chatTools.lightboxZoomOut": "Zoom out",
  "chatTools.lightboxZoomReset": "Reset zoom",
  "chatTools.lightboxClose": "Close image preview",
  "chatTools.openImageLightbox": "Inspect image: {name}",

  // Image Diff
  "chatTools.imageSideBySide": "Side-by-side",
  "chatTools.imageSlider": "Slider",
  "chatTools.imageSliderRange": "Drag slider to compare before and after images",
  "chatTools.imageBefore": "Before (HEAD)",
  "chatTools.imageAfter": "Working tree",
  "chatTools.imageAdded": "Added image",
  "chatTools.imageDeleted": "Deleted image",
  "chatTools.imageModified": "Modified image",
  "chatTools.imageRenamed": "Renamed image",
  "chatTools.imageLoading": "Loading image diff…",
  "chatTools.imageUnavailable": "Preview unavailable",
  "chatTools.imageTooLarge": "Image exceeds 5 MB inline limit ({size})",
  "chatTools.imageLoadFailed": "Failed to load image diff: {error}",
  "chatTools.imageDimensions": "{width} × {height}",
  "chatTools.imageClickToInspect": "Click to inspect: {label}"
} as const satisfies Record<keyof typeof zhChatTools, string>;
