/** 会话脱敏 HTML 导出、对话内搜索、图片 Diff 与 Lightbox 简体中文词库 */
export const zhChatTools = {
  // 会话导出
  "chatTools.exportHtml": "导出 HTML（脱敏）",
  "chatTools.exportHtmlDone": "已导出脱敏 HTML",
  "chatTools.exportHtmlError": "导出 HTML 失败",

  // 对话内 Ctrl+F 搜索
  "chatTools.findPlaceholder": "在当前对话中搜索消息、思考与工具输出…",
  "chatTools.findCount": "{current} / {total}",
  "chatTools.findNoResults": "无匹配",
  "chatTools.findPrev": "上一条匹配",
  "chatTools.findNext": "下一条匹配",
  "chatTools.findClose": "关闭对话搜索",
  "chatTools.findOpenLabel": "对话内搜索",
  "chatTools.thinkingFollow": "跟随最新",
  "chatTools.thinkingChars": "{count} 字",
  "chatTools.workedForLessThanSec": "已运行 < 1 秒",
  "chatTools.workedForSeconds": "已运行 {seconds} 秒",
  "chatTools.workedForMinutes": "已运行 {minutes} 分钟",
  "chatTools.workedStepSummary": "共 {steps} 步",
  "chatTools.workedStepToolSummary": "共 {steps} 步 · {tools} 次工具调用",
  "chatTools.workingInProgress": "正在思考与执行…",
  "chatTools.toggleWorkLog": "展开或收起思考与工具执行过程",
  "chatTools.workCmdOne": "运行 1 条命令",
  "chatTools.workCmdMany": "运行 {count} 条命令",
  "chatTools.workEditOne": "编辑 1 个文件",
  "chatTools.workEditMany": "编辑 {count} 个文件",
  "chatTools.workCreateOne": "创建 1 个文件",
  "chatTools.workCreateMany": "创建 {count} 个文件",
  "chatTools.workFailedCount": "{count} 失败",
  "chatTools.workJoiner": "，",
  "chatTools.workCountAria": "代码改动 +{added} -{removed}",

  // 图片 Lightbox
  "chatTools.lightboxTitle": "图片预览",
  "chatTools.lightboxZoomIn": "放大图片",
  "chatTools.lightboxZoomOut": "缩小图片",
  "chatTools.lightboxZoomReset": "重置缩放",
  "chatTools.lightboxClose": "关闭图片预览",
  "chatTools.openImageLightbox": "查看大图：{name}",

  // 图片 Diff
  "chatTools.imageSideBySide": "并排对照",
  "chatTools.imageSlider": "滑块对比",
  "chatTools.imageSliderRange": "拖动滑块对比修改前后图片",
  "chatTools.imageBefore": "修改前 (HEAD)",
  "chatTools.imageAfter": "修改后 (工作区)",
  "chatTools.imageAdded": "新增图片",
  "chatTools.imageDeleted": "已删除图片",
  "chatTools.imageModified": "已修改图片",
  "chatTools.imageRenamed": "已重命名图片",
  "chatTools.imageLoading": "正在加载图片对比…",
  "chatTools.imageUnavailable": "暂无图片预览",
  "chatTools.imageTooLarge": "图片超过 5 MB 上限，已跳过内联预览（{size}）",
  "chatTools.imageLoadFailed": "加载图片对比失败：{error}",
  "chatTools.imageDimensions": "{width} × {height}",
  "chatTools.imageClickToInspect": "点击查看大图：{label}"
} as const;
