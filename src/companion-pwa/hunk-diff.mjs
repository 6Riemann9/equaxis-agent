/**
 * 自适应 Hunk 折叠 Diff 解析与移动端单栏安全渲染模块（Node ESM 与浏览器 PWA 共用）。
 */

export function createHunkDiffToolkit() {
  const DEFAULT_MAX_HUNK_LINES = 40;
  const DEFAULT_MAX_FILE_LINES = 400;
  const DEFAULT_LARGE_FILE_BYTES = 128 * 1024;
  const LF = String.fromCharCode(10);
  const CR = String.fromCharCode(13);

  function escapeHtml(value) {
    return String(value === undefined || value === null ? "" : value)
      .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;").replace(/'/g, "&#39;").replace(/`/g, "&#96;");
  }

  function cleanDiffPath(raw) {
    let val = String(raw || "").trim();
    if (!val || val === "/dev/null") return "/dev/null";
    if (val.startsWith('"') && val.endsWith('"') && val.length >= 2) val = val.slice(1, -1);
    const tabIdx = val.indexOf("\t");
    if (tabIdx !== -1) val = val.slice(0, tabIdx);
    return val.startsWith("a/") || val.startsWith("b/") ? val.slice(2) : val;
  }

  function parseHunkHeader(line) {
    const m = /^@@\s+-(\d+)(?:,(\d+))?\s+\+(\d+)(?:,(\d+))?\s+@@(.*)$/.exec(line);
    if (!m) return null;
    return {
      oldStart: Number(m[1]), oldLines: m[2] === undefined ? 1 : Number(m[2]),
      newStart: Number(m[3]), newLines: m[4] === undefined ? 1 : Number(m[4]),
      contextHeader: String(m[5] || "").trim()
    };
  }

  function parseGitHeaderPaths(line) {
    const body = line.slice(11).trim();
    const quoted = /^"([^"]+)"\s+"([^"]+)"$/.exec(body);
    if (quoted) return { oldPath: cleanDiffPath(quoted[1]), newPath: cleanDiffPath(quoted[2]) };
    const bIdx = body.indexOf(" b/");
    if (bIdx > 0) return { oldPath: cleanDiffPath(body.slice(0, bIdx)), newPath: cleanDiffPath(body.slice(bIdx + 1)) };
    const parts = body.split(" ");
    return { oldPath: cleanDiffPath(parts[0] || ""), newPath: cleanDiffPath(parts[1] || parts[0] || "") };
  }

  function finalizeFile(file, idx, opts) {
    const maxHunkLines = Math.max(1, Number(opts.maxHunkLines) || DEFAULT_MAX_HUNK_LINES);
    const maxFileLines = Math.max(1, Number(opts.maxFileLines) || DEFAULT_MAX_FILE_LINES);
    const maxFileBytes = Math.max(1, Number(opts.maxFileBytes) || DEFAULT_LARGE_FILE_BYTES);
    const fileId = "f-" + idx;
    const pathName = file.newPath && file.newPath !== "/dev/null" ? file.newPath : (file.oldPath || "unknown");
    const status = (file.oldPath === "/dev/null" || file.isNew) ? "added"
      : (file.newPath === "/dev/null" || file.isDeleted) ? "deleted"
        : file.isRenamed ? "renamed" : "modified";
    let additions = 0, deletions = 0, totalLines = 0;
    for (const h of file.hunks) {
      h.lineCount = h.lines.length;
      h.oversized = h.lineCount > maxHunkLines;
      additions += h.additions; deletions += h.deletions; totalLines += h.lineCount;
    }
    const extBytes = opts.fileSizes && typeof opts.fileSizes[pathName] === "number" ? opts.fileSizes[pathName] : 0;
    const isLarge = Boolean(file.byteLength > maxFileBytes || extBytes > maxFileBytes || totalLines > maxFileLines);
    const collapsedByDefault = Boolean(file.isBinary || isLarge);
    const collapseReason = file.isBinary ? "binary" : (isLarge ? "large_file" : null);
    file.hunks.forEach((h, hIdx) => {
      h.id = fileId + "-h-" + hIdx;
      h.index = hIdx;
      h.defaultCollapsed = Boolean(collapsedByDefault || h.oversized);
      h.collapseReason = collapseReason || (h.oversized ? "oversized_hunk" : null);
    });
    return {
      fileId, index: idx, path: pathName,
      oldPath: file.oldPath || pathName, newPath: file.newPath || pathName,
      status, isBinary: Boolean(file.isBinary), isLarge,
      byteLength: Math.max(file.byteLength, extBytes), totalLines, additions, deletions,
      collapsedByDefault, collapseReason, hunks: file.hunks
    };
  }

  function parseUnifiedDiff(diffText, options = {}) {
    const raw = String(diffText || "");
    if (!raw.trim()) return { files: [], stats: { files: 0, hunks: 0, additions: 0, deletions: 0, collapsedHunks: 0 } };
    const lines = raw.split(LF).map((l) => (l.endsWith(CR) ? l.slice(0, -1) : l));
    const files = [];
    let curFile = null, curHunk = null, oldRem = 0, newRem = 0, curOld = 0, curNew = 0;
    function startFile(oldPath, newPath) {
      if (curFile) files.push(curFile);
      curHunk = null; oldRem = 0; newRem = 0;
      curFile = {
        oldPath: oldPath || "", newPath: newPath || "",
        isNew: oldPath === "/dev/null", isDeleted: newPath === "/dev/null",
        isRenamed: false, isBinary: false, byteLength: 0, hunks: []
      };
      return curFile;
    }
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      const inHunk = Boolean(curHunk && (oldRem > 0 || newRem > 0));
      if (!inHunk && line.startsWith("diff --git ")) {
        const p = parseGitHeaderPaths(line);
        startFile(p.oldPath, p.newPath); curFile.byteLength += line.length + 1; continue;
      }
      if (!inHunk && line.startsWith("--- ")) {
        const oldP = cleanDiffPath(line.slice(4));
        const nextLine = lines[i + 1] || "";
        if (!curFile || curFile.hunks.length > 0 || curFile.isBinary) {
          startFile(oldP, nextLine.startsWith("+++ ") ? cleanDiffPath(nextLine.slice(4)) : "");
        } else { curFile.oldPath = oldP; curFile.isNew = oldP === "/dev/null"; }
        curFile.byteLength += line.length + 1; continue;
      }
      if (!inHunk && line.startsWith("+++ ") && curFile) {
        const newP = cleanDiffPath(line.slice(4));
        curFile.newPath = newP; curFile.isDeleted = newP === "/dev/null"; curFile.byteLength += line.length + 1; continue;
      }
      if (!inHunk && curFile) {
        if (line.startsWith("new file mode")) { curFile.isNew = true; continue; }
        if (line.startsWith("deleted file mode")) { curFile.isDeleted = true; continue; }
        if (line.startsWith("rename from ")) { curFile.isRenamed = true; curFile.oldPath = cleanDiffPath(line.slice(12)); continue; }
        if (line.startsWith("rename to ")) { curFile.isRenamed = true; curFile.newPath = cleanDiffPath(line.slice(10)); continue; }
        if (line.startsWith("Binary files ") || line === "GIT binary patch") { curFile.isBinary = true; curFile.byteLength += line.length + 1; continue; }
        if (line.startsWith("index ") || line.startsWith("similarity index")) continue;
      }
      if (line.startsWith("@@ ")) {
        const hdr = parseHunkHeader(line);
        if (hdr) {
          if (!curFile) startFile("file", "file");
          curHunk = {
            id: "", index: curFile.hunks.length, header: line, contextHeader: hdr.contextHeader,
            oldStart: hdr.oldStart, oldLines: hdr.oldLines, newStart: hdr.newStart, newLines: hdr.newLines,
            additions: 0, deletions: 0, lineCount: 0, oversized: false, defaultCollapsed: false, collapseReason: null, lines: []
          };
          curFile.hunks.push(curHunk);
          oldRem = hdr.oldLines; newRem = hdr.newLines; curOld = hdr.oldStart; curNew = hdr.newStart;
          curFile.byteLength += line.length + 1; continue;
        }
      }
      if (curHunk && curFile) {
        curFile.byteLength += line.length + 1;
        if (line.indexOf("\0") !== -1) curFile.isBinary = true;
        if (line.startsWith("+")) {
          curHunk.lines.push({ type: "added", sign: "+", oldLine: null, newLine: curNew++, text: line.slice(1) });
          curHunk.additions += 1; if (newRem > 0) newRem -= 1;
        } else if (line.startsWith("-")) {
          curHunk.lines.push({ type: "removed", sign: "-", oldLine: curOld++, newLine: null, text: line.slice(1) });
          curHunk.deletions += 1; if (oldRem > 0) oldRem -= 1;
        } else if (line.startsWith("\\")) {
          curHunk.lines.push({ type: "meta", sign: "\\", oldLine: null, newLine: null, text: line.slice(1).trim() });
        } else {
          curHunk.lines.push({ type: "context", sign: " ", oldLine: curOld++, newLine: curNew++, text: line.startsWith(" ") ? line.slice(1) : line });
          if (oldRem > 0) oldRem -= 1; if (newRem > 0) newRem -= 1;
        }
      }
    }
    if (curFile) files.push(curFile);
    const finalized = files.map((f, idx) => finalizeFile(f, idx, options));
    return {
      files: finalized,
      stats: {
        files: finalized.length,
        hunks: finalized.reduce((s, f) => s + f.hunks.length, 0),
        additions: finalized.reduce((s, f) => s + f.additions, 0),
        deletions: finalized.reduce((s, f) => s + f.deletions, 0),
        collapsedHunks: finalized.reduce((s, f) => s + f.hunks.filter((h) => h.defaultCollapsed).length, 0)
      }
    };
  }

  function fromArtifactDiff(payload, options = {}) {
    if (!payload || !Array.isArray(payload.hunks)) return parseUnifiedDiff("", options);
    const hunkLines = [];
    let oldLine = 1, newLine = 1, additions = 0, deletions = 0;
    for (const item of payload.hunks) {
      if (item.type === "added") {
        hunkLines.push({ type: "added", sign: "+", oldLine: null, newLine: newLine++, text: String(item.text ?? "") }); additions += 1;
      } else if (item.type === "removed") {
        hunkLines.push({ type: "removed", sign: "-", oldLine: oldLine++, newLine: null, text: String(item.text ?? "") }); deletions += 1;
      } else if (item.type === "too-large") {
        hunkLines.push({ type: "meta", sign: "!", oldLine: null, newLine: null, text: String(item.text ?? "") });
      } else {
        hunkLines.push({ type: "context", sign: " ", oldLine: oldLine++, newLine: newLine++, text: String(item.text ?? "") });
      }
    }
    const rawFile = {
      oldPath: payload.mode === "added" ? "/dev/null" : String(payload.path || "file"), newPath: String(payload.path || "file"),
      isNew: payload.mode === "added", isDeleted: false, isRenamed: false,
      isBinary: payload.hunks.some((l) => l.type === "too-large"),
      byteLength: hunkLines.reduce((s, l) => s + l.text.length + 2, 0),
      hunks: hunkLines.length ? [{
        id: "", index: 0, header: "@@ -1," + (oldLine - 1) + " +1," + (newLine - 1) + " @@", contextHeader: "",
        oldStart: 1, oldLines: oldLine - 1, newStart: 1, newLines: newLine - 1,
        additions, deletions, lineCount: hunkLines.length, oversized: false, defaultCollapsed: false, collapseReason: null, lines: hunkLines
      }] : []
    };
    const file = finalizeFile(rawFile, 0, options);
    return { files: [file], stats: { files: 1, hunks: file.hunks.length, additions: file.additions, deletions: file.deletions, collapsedHunks: file.hunks.filter((h) => h.defaultCollapsed).length } };
  }

  function createHunkDiffState(parsedDiff, options = {}) {
    const hunks = Object.assign({}, options.hunks || {});
    const files = Object.assign({}, options.files || {});
    for (const f of (parsedDiff && parsedDiff.files) || []) {
      if (!Object.prototype.hasOwnProperty.call(files, f.fileId)) files[f.fileId] = !f.collapsedByDefault;
      for (const h of f.hunks || []) {
        if (!Object.prototype.hasOwnProperty.call(hunks, h.id)) hunks[h.id] = !h.defaultCollapsed;
      }
    }
    return { hunks, files };
  }

  function isFileExpanded(state, file) {
    return state && state.files && Object.prototype.hasOwnProperty.call(state.files, file.fileId)
      ? Boolean(state.files[file.fileId]) : !file.collapsedByDefault;
  }

  function isHunkExpanded(state, hunk) {
    return state && state.hunks && Object.prototype.hasOwnProperty.call(state.hunks, hunk.id)
      ? Boolean(state.hunks[hunk.id]) : !hunk.defaultCollapsed;
  }

  function toggleHunkState(state, hunkId, expanded) {
    const base = state || { hunks: {}, files: {} };
    const nextVal = typeof expanded === "boolean" ? expanded : !base.hunks[hunkId];
    return { files: Object.assign({}, base.files), hunks: Object.assign({}, base.hunks, { [hunkId]: nextVal }) };
  }

  function toggleFileState(state, fileId, expanded) {
    const base = state || { hunks: {}, files: {} };
    const nextVal = typeof expanded === "boolean" ? expanded : !base.files[fileId];
    return { files: Object.assign({}, base.files, { [fileId]: nextVal }), hunks: Object.assign({}, base.hunks) };
  }

  function renderHunkDiffHtml(diffInput, options = {}) {
    const parsed = typeof diffInput === "string" ? parseUnifiedDiff(diffInput, options)
      : (diffInput && Array.isArray(diffInput.files) ? diffInput : parseUnifiedDiff("", options));
    const state = options.state || createHunkDiffState(parsed);
    if (!parsed.files.length) return '<div class="hdiff-root" data-hdiff="1"><p class="muted">No diff changes.</p></div>';
    const maxHunkLines = Math.max(1, Number(options.maxHunkLines) || DEFAULT_MAX_HUNK_LINES);
    const fileHtml = parsed.files.map((file) => {
      const fileOpen = isFileExpanded(state, file);
      const reasonBadge = file.isBinary ? '<span class="hdiff-badge warn">binary</span>'
        : file.isLarge ? '<span class="hdiff-badge warn">large</span>' : "";
      const headHtml = '<button type="button" class="hdiff-file-head" data-hdiff-file-toggle="' + escapeHtml(file.fileId)
        + '" aria-expanded="' + (fileOpen ? "true" : "false") + '"><span class="hdiff-file-path">' + escapeHtml(file.path) + "</span>"
        + '<span class="hdiff-file-meta"><span class="hdiff-badge">' + escapeHtml(file.status) + "</span>" + reasonBadge
        + '<span class="hdiff-stat-add">+' + file.additions + '</span><span class="hdiff-stat-del">-' + file.deletions
        + '</span><span class="hdiff-chevron">' + (fileOpen ? "▾" : "▸") + "</span></span></button>";
      if (!fileOpen) {
        const why = file.isBinary ? "Binary file collapsed by default" : file.isLarge ? "Large file collapsed by default" : "File collapsed";
        return '<section class="hdiff-file" data-file-id="' + escapeHtml(file.fileId) + '">' + headHtml
          + '<div class="hdiff-collapsed">' + escapeHtml(why) + " (+" + file.additions + " / -" + file.deletions + ") — tap header to expand</div></section>";
      }
      if (file.isBinary) {
        return '<section class="hdiff-file" data-file-id="' + escapeHtml(file.fileId) + '">' + headHtml
          + '<div class="hdiff-collapsed">Binary file diff cannot be displayed line-by-line.</div></section>';
      }
      const hunksHtml = file.hunks.map((hunk) => {
        const open = isHunkExpanded(state, hunk);
        const hunkHead = '<button type="button" class="hdiff-hunk-head" data-hdiff-hunk-toggle="' + escapeHtml(hunk.id)
          + '" aria-expanded="' + (open ? "true" : "false") + '"><span class="hdiff-hunk-title">' + escapeHtml(hunk.header) + "</span>"
          + '<span class="hdiff-hunk-meta">+' + hunk.additions + " -" + hunk.deletions + (hunk.oversized ? " · oversized" : "")
          + " · " + (open ? "Collapse" : "Expand (" + hunk.lineCount + " lines)") + "</span></button>";
        if (!open) {
          const hint = hunk.oversized ? "Collapsed oversized hunk (" + hunk.lineCount + " lines > " + maxHunkLines + ") — tap to expand"
            : "Collapsed hunk (" + hunk.lineCount + " lines) — tap to expand";
          return '<div class="hdiff-hunk" data-hunk-id="' + escapeHtml(hunk.id) + '">' + hunkHead + '<div class="hdiff-collapsed">' + escapeHtml(hint) + "</div></div>";
        }
        const rows = hunk.lines.map((line) => {
          const ln = line.newLine !== null ? line.newLine : (line.oldLine !== null ? line.oldLine : "");
          return '<div class="hdiff-line hdiff-' + escapeHtml(line.type) + '"><span class="hdiff-ln">' + escapeHtml(ln)
            + '</span><span class="hdiff-sign">' + escapeHtml(line.sign) + '</span><code class="hdiff-code">' + escapeHtml(line.text) + "</code></div>";
        }).join("");
        return '<div class="hdiff-hunk" data-hunk-id="' + escapeHtml(hunk.id) + '">' + hunkHead + '<div class="hdiff-lines">' + rows + "</div></div>";
      }).join("");
      return '<section class="hdiff-file" data-file-id="' + escapeHtml(file.fileId) + '">' + headHtml + hunksHtml + "</section>";
    }).join("");
    return '<div class="hdiff-root" data-hdiff="1">' + fileHtml + "</div>";
  }

  return {
    DEFAULT_MAX_HUNK_LINES, DEFAULT_MAX_FILE_LINES, DEFAULT_LARGE_FILE_BYTES,
    escapeHtml, parseUnifiedDiff, fromArtifactDiff, createHunkDiffState,
    isFileExpanded, isHunkExpanded, toggleHunkState, toggleFileState, renderHunkDiffHtml
  };
}

const toolkit = createHunkDiffToolkit();
export const {
  DEFAULT_MAX_HUNK_LINES, DEFAULT_MAX_FILE_LINES, DEFAULT_LARGE_FILE_BYTES,
  escapeHtml, parseUnifiedDiff, fromArtifactDiff, createHunkDiffState,
  isFileExpanded, isHunkExpanded, toggleHunkState, toggleFileState, renderHunkDiffHtml
} = toolkit;
