import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const desktopRoot = path.resolve(__dirname, "..");
const cacheDir = path.join(
  desktopRoot,
  "node_modules",
  ".cache",
  `equaxis-composer-att-test-${process.pid}`
);

let modPromise = null;
async function loadComposerAttachments() {
  if (!modPromise) {
    modPromise = (async () => {
      fs.mkdirSync(cacheDir, { recursive: true });
      await build({
        entryPoints: [
          path.join(desktopRoot, "src", "renderer", "lib", "composer-attachments.ts")
        ],
        outdir: cacheDir,
        outExtension: { ".js": ".mjs" },
        bundle: true,
        splitting: false,
        platform: "neutral",
        format: "esm",
        target: "node22",
        logLevel: "silent"
      });
      return await import(
        pathToFileURL(path.join(cacheDir, "composer-attachments.mjs")).href
      );
    })();
  }
  return await modPromise;
}

after(() => {
  try {
    fs.rmSync(cacheDir, { recursive: true, force: true });
  } catch {
    // best effort
  }
});

test("formatAttachmentPromptPrefix serializes files and folders and escapes XML attributes", async () => {
  const m = await loadComposerAttachments();
  const prefix = m.formatAttachmentPromptPrefix([
    {
      id: "1",
      kind: "folder",
      name: 'docs "v1"',
      path: 'C:\\proj\\docs "v1" & <tmp>'
    },
    {
      id: "2",
      kind: "file",
      name: "spec&draft.md",
      mimeType: "text/markdown",
      size: 2048,
      content: "# Hello\nWorld",
      truncated: true
    },
    {
      id: "3",
      kind: "image",
      name: "shot.png",
      mimeType: "image/png",
      size: 128,
      data: "AQID",
      previewUrl: "data:image/png;base64,AQID"
    }
  ]);

  assert.match(prefix, /^<attached_folder path="C:\\proj\\docs &quot;v1&quot; &amp; &lt;tmp&gt;" \/>/);
  assert.match(
    prefix,
    /<attached_file name="spec&amp;draft\.md" size="2\.0 KB" truncated="true">\n# Hello\nWorld\n<\/attached_file>/
  );
  // 图片走多模态 images 字段，不混入文本前缀
  assert.equal(prefix.includes("AQID"), false);
});

test("extractPromptImages filters unsupported MIME types and keeps valid image payloads", async () => {
  const m = await loadComposerAttachments();
  const attachments = [
    {
      id: "img1",
      kind: "image",
      name: "ok.png",
      mimeType: "image/png",
      size: 64,
      data: "iVBORw0KGgo=",
      previewUrl: "data:image/png;base64,iVBORw0KGgo="
    },
    {
      id: "img2",
      kind: "image",
      name: "bad.svg",
      mimeType: "image/svg+xml",
      size: 64,
      data: "PHN2Zz4=",
      previewUrl: "data:image/svg+xml;base64,PHN2Zz4="
    },
    {
      id: "f1",
      kind: "file",
      name: "notes.txt",
      mimeType: "text/plain",
      size: 12,
      content: "notes"
    }
  ];

  const promptImages = m.extractPromptImages(attachments);
  assert.deepEqual(promptImages, [
    {
      type: "image",
      data: "iVBORw0KGgo=",
      mimeType: "image/png",
      name: "ok.png"
    }
  ]);

  const chatAttachments = m.toChatMessageAttachments(attachments);
  assert.equal(chatAttachments.length, 3);
  assert.equal(chatAttachments[0].kind, "image");
  assert.equal(chatAttachments[2].kind, "file");
});

test("estimateSessionContextUsage computes token breakdown and clamps percentage to [0, 100]", async () => {
  const m = await loadComposerAttachments();

  const empty = m.estimateSessionContextUsage({
    messages: [],
    contextWindow: 100_000
  });
  assert.equal(empty.usedTokens, 0);
  assert.equal(empty.percent, 0);

  const normal = m.estimateSessionContextUsage({
    messages: [
      {
        id: "m1",
        role: "user",
        text: "请检查这段代码的性能瓶颈",
        timestamp: 1
      },
      {
        id: "m2",
        role: "assistant",
        text: "Looks clean overall.",
        thinking: "Checking hot loops.",
        tools: [{ id: "t1", name: "bash", argsSummary: "git status", status: "done", output: "ok" }],
        timestamp: 2
      }
    ],
    globalInstructions: "Always answer concisely.",
    draft: "Can we optimize further?",
    attachments: [
      {
        id: "a1",
        kind: "image",
        name: "ui.png",
        mimeType: "image/png",
        size: 100,
        data: "AQID",
        previewUrl: "data:image/png;base64,AQID"
      }
    ],
    contextWindow: 128_000
  });
  assert.ok(normal.messageTokens > 0);
  assert.ok(normal.systemTokens > 0);
  assert.ok(normal.draftTokens >= 1000);
  assert.ok(normal.percent > 0 && normal.percent < 100);

  const overflow = m.estimateSessionContextUsage({
    messages: [
      {
        id: "huge",
        role: "assistant",
        text: "x".repeat(20_000),
        timestamp: 3
      }
    ],
    contextWindow: 500
  });
  assert.equal(overflow.percent, 100);
});

test("attachment size limits are raised to 20 MB", async () => {
  const m = await loadComposerAttachments();
  const twentyMb = 20 * 1024 * 1024;
  assert.equal(m.MAX_ATTACHMENT_FILE_BYTES, twentyMb);
  assert.equal(m.MAX_TOTAL_ATTACHMENT_BYTES, twentyMb);
  assert.equal(m.MAX_IMAGE_FILE_BYTES, twentyMb);
  assert.equal(m.MAX_TEXT_FILE_BYTES, twentyMb);
});

test("oversized files with local paths degrade to file-ref without reading content or consuming inline budget", async () => {
  const m = await loadComposerAttachments();
  const hugeWav = {
    name: "录音_20261129_123755.wav",
    type: "audio/wav",
    size: 25 * 1024 * 1024,
    text: async () => {
      throw new Error("should not read oversized wav");
    }
  };
  const hugeImg = {
    name: "large-photo.png",
    type: "image/png",
    size: 22 * 1024 * 1024,
    text: async () => {
      throw new Error("should not read oversized image");
    }
  };
  const hugeLog = {
    name: "server.log",
    type: "text/plain",
    size: 21 * 1024 * 1024,
    text: async () => {
      throw new Error("should not read oversized log");
    }
  };
  const smallText = {
    name: "notes.txt",
    type: "text/plain",
    size: 11,
    text: async () => "hello world"
  };

  const pathMap = new Map([
    [hugeWav, "D:\\audio\\录音_20261129_123755.wav"],
    [hugeImg, "D:\\images\\large-photo.png"],
    [hugeLog, "D:\\logs\\server.log"],
    [smallText, "D:\\docs\\notes.txt"]
  ]);

  const res = await m.readBrowserFilesToAttachments(
    [hugeWav, hugeImg, hugeLog, smallText],
    [],
    "zh",
    { resolveFilePath: (file) => pathMap.get(file) ?? null }
  );

  assert.deepEqual(res.errors, []);
  assert.equal(res.added.length, 4);

  for (let i = 0; i < 3; i += 1) {
    assert.equal(res.added[i].kind, "file-ref");
    assert.equal(res.added[i].reason, "size-limit");
  }
  assert.equal(res.added[0].path, "D:\\audio\\录音_20261129_123755.wav");
  assert.equal(res.added[3].kind, "file");
  assert.equal(res.added[3].content, "hello world");
  assert.equal(res.added[3].path, "D:\\docs\\notes.txt");

  const prefix = m.formatAttachmentPromptPrefix(res.added);
  assert.match(
    prefix,
    /<attached_file name="录音_20261129_123755\.wav" path="D:\\audio\\录音_20261129_123755\.wav" size="25\.00 MB" mime="audio\/wav" reference="local_path" \/>/
  );
  assert.match(
    prefix,
    /<attached_file name="large-photo\.png" path="D:\\images\\large-photo\.png" size="22\.00 MB" mime="image\/png" reference="local_path" \/>/
  );
  assert.match(
    prefix,
    /<attached_file name="notes\.txt" path="D:\\docs\\notes\.txt" size="11 B">\nhello world\n<\/attached_file>/
  );

  const chatAttachments = m.toChatMessageAttachments(res.added);
  assert.equal(chatAttachments[0].referenceOnly, true);
  assert.equal(chatAttachments[0].path, "D:\\audio\\录音_20261129_123755.wav");
  assert.equal(chatAttachments[3].referenceOnly, undefined);
  assert.equal(chatAttachments[3].path, "D:\\docs\\notes.txt");

  assert.deepEqual(m.extractPromptImages(res.added), []);
});

test("cumulative size over 20 MB falls back to local path and deduplicates repeated paths", async () => {
  const m = await loadComposerAttachments();
  const existing = [
    {
      id: "exist-1",
      kind: "file",
      name: "existing.txt",
      mimeType: "text/plain",
      size: 12 * 1024 * 1024,
      content: "x"
    },
    {
      id: "exist-ref",
      kind: "file-ref",
      name: "dup.wav",
      mimeType: "audio/wav",
      size: 10 * 1024 * 1024,
      path: "C:\\Audio\\dup.wav",
      reason: "size-limit"
    }
  ];

  const overflowText = {
    name: "big-part.txt",
    type: "text/plain",
    size: 10 * 1024 * 1024,
    text: async () => {
      throw new Error("should not read when total exceeds 20 MB");
    }
  };
  const duplicateRef = {
    name: "dup.wav",
    type: "audio/wav",
    size: 10 * 1024 * 1024,
    text: async () => {
      throw new Error("should not read duplicate");
    }
  };

  const pathMap = new Map([
    [overflowText, "C:\\Data\\big-part.txt"],
    [duplicateRef, "c:\\audio\\dup.wav"]
  ]);

  const res = await m.readBrowserFilesToAttachments(
    [overflowText, duplicateRef],
    existing,
    "zh",
    { resolveFilePath: (file) => pathMap.get(file) ?? null }
  );

  assert.deepEqual(res.errors, []);
  assert.equal(res.added.length, 1);
  assert.equal(res.added[0].kind, "file-ref");
  assert.equal(res.added[0].reason, "size-limit");
  assert.equal(res.added[0].path, "C:\\Data\\big-part.txt");
});

test("binary files under 20 MB use local path when available and report error otherwise", async () => {
  const m = await loadComposerAttachments();
  const wavWithPath = {
    name: "录音_20261129_123755.wav",
    type: "audio/wav",
    size: 8 * 1024 * 1024,
    text: async () => {
      throw new Error("should not read binary wav");
    }
  };
  const wavWithoutPath = {
    name: "录音_20261129_123755.wav",
    type: "audio/wav",
    size: 8 * 1024 * 1024
  };

  const withPathRes = await m.readBrowserFilesToAttachments([wavWithPath], [], "zh", {
    resolveFilePath: () => "E:\\recordings\\录音_20261129_123755.wav"
  });
  assert.deepEqual(withPathRes.errors, []);
  assert.equal(withPathRes.added.length, 1);
  assert.equal(withPathRes.added[0].kind, "file-ref");
  assert.equal(withPathRes.added[0].reason, "binary");
  assert.equal(withPathRes.added[0].path, "E:\\recordings\\录音_20261129_123755.wav");

  const withoutPathRes = await m.readBrowserFilesToAttachments([wavWithoutPath], [], "zh");
  assert.equal(withoutPathRes.added.length, 0);
  assert.equal(withoutPathRes.errors.length, 1);
  assert.match(withoutPathRes.errors[0], /不支持二进制或未知格式文件/);
});

test("oversized files without local path report 20.00 MB limit error", async () => {
  const m = await loadComposerAttachments();
  const oversized = {
    name: "huge.bin",
    type: "application/octet-stream",
    size: 25 * 1024 * 1024
  };

  const resZh = await m.readBrowserFilesToAttachments([oversized], [], "zh");
  assert.equal(resZh.added.length, 0);
  assert.equal(resZh.errors.length, 1);
  assert.match(resZh.errors[0], /20\.00 MB/);

  const resEn = await m.readBrowserFilesToAttachments([oversized], [], "en");
  assert.equal(resEn.added.length, 0);
  assert.equal(resEn.errors.length, 1);
  assert.match(resEn.errors[0], /20\.00 MB/);
});

test("estimateSessionContextUsage estimates path tokens only for file-ref attachments", async () => {
  const m = await loadComposerAttachments();
  const usage = m.estimateSessionContextUsage({
    messages: [],
    attachments: [
      {
        id: "ref-1",
        kind: "file-ref",
        name: "recording.wav",
        mimeType: "audio/wav",
        size: 50 * 1024 * 1024,
        path: "C:\\Users\\demo\\recording.wav",
        reason: "size-limit"
      }
    ],
    contextWindow: 128_000
  });

  assert.ok(usage.draftTokens > 0);
  assert.ok(usage.draftTokens < 100);
});

test("quote attachments serialize cleanly, deduplicate, convert to chat attachments, and count tokens", async () => {
  const m = await loadComposerAttachments();
  assert.equal(m.createQuoteAttachment("   \r\n "), null);

  const q1 = m.createQuoteAttachment("第一行引用\r\n第二行引用");
  assert.ok(q1);
  assert.equal(q1.kind, "quote");
  assert.equal(q1.content, "第一行引用\n第二行引用");

  // 相同内容去重，不同内容追加
  const listAfterDup = m.appendQuoteAttachment([q1], "第一行引用\n第二行引用");
  assert.equal(listAfterDup.length, 1);
  const listAfterSecond = m.appendQuoteAttachment(listAfterDup, "另一段引用");
  assert.equal(listAfterSecond.length, 2);

  const prefix = m.formatAttachmentPromptPrefix(listAfterSecond);
  assert.match(prefix, /^<equaxis_quote>\n第一行引用\n第二行引用\n<\/equaxis_quote>/);
  assert.match(prefix, /<equaxis_quote>\n另一段引用\n<\/equaxis_quote>$/);

  const chatAtts = m.toChatMessageAttachments(listAfterSecond);
  assert.deepEqual(
    chatAtts.map((a) => ({ kind: a.kind, content: a.content })),
    [
      { kind: "quote", content: "第一行引用\n第二行引用" },
      { kind: "quote", content: "另一段引用" }
    ]
  );

  const usage = m.estimateSessionContextUsage({
    messages: [
      {
        id: "u-q-1",
        role: "user",
        text: "请分析这段内容",
        attachments: chatAtts,
        timestamp: 1
      }
    ],
    attachments: listAfterSecond,
    contextWindow: 128_000
  });
  assert.ok(usage.messageTokens > 20);
  assert.ok(usage.draftTokens > 20);
});

test("command attachments deduplicate, enforce cap independently, pop last, and omit prompt/display duplication", async () => {
  const m = await loadComposerAttachments();
  assert.equal(m.createCommandAttachment("   /  "), null);
  assert.equal(m.createCommandAttachment("/usr/local"), null);

  const c1 = m.createCommandAttachment("/btw");
  assert.ok(c1);
  assert.equal(c1.kind, "command");
  assert.equal(c1.name, "btw");

  let list = m.appendCommandAttachment([], "btw");
  assert.equal(list.length, 1);
  list = m.appendCommandAttachment(list, "BTW");
  assert.equal(list.length, 1);
  list = m.appendCommandAttachment(list, "/goal");
  assert.equal(list.length, 2);
  assert.equal(list[1].name, "goal");

  // 超过 MAX_COMPOSER_COMMANDS 上限不再追加，但不占用 8 个文件上限
  for (const name of ["swarm", "plan", "learn", "grill-me", "compact"]) {
    list = m.appendCommandAttachment(list, name);
  }
  assert.equal(list.length, m.MAX_COMPOSER_COMMANDS);

  // formatAttachmentPromptPrefix 与 toChatMessageAttachments 跳过 command
  assert.equal(m.formatAttachmentPromptPrefix(list), "");
  assert.deepEqual(m.toChatMessageAttachments(list), []);

  const usage = m.estimateSessionContextUsage({
    messages: [],
    attachments: list,
    contextWindow: 128_000
  });
  assert.ok(usage.draftTokens > 0);

  const popped = m.removeLastCommandAttachment(list);
  assert.equal(popped.length, m.MAX_COMPOSER_COMMANDS - 1);
  assert.equal(popped.some((i) => i.name === "grill-me"), false);
});

test("mention attachments deduplicate, enforce independent cap, pop mixed tokens, and skip chat display duplication", async () => {
  const m = await loadComposerAttachments();
  assert.equal(m.createMentionAttachment("  @@  "), null);

  const m1 = m.createMentionAttachment("@desktop/src/App.tsx");
  assert.ok(m1);
  assert.equal(m1.kind, "mention");
  assert.equal(m1.path, "desktop/src/App.tsx");
  assert.equal(m1.name, "App.tsx");

  let list = m.appendMentionAttachment([], "README.md");
  assert.equal(list.length, 1);
  list = m.appendMentionAttachment(list, "@readme.md");
  assert.equal(list.length, 1);

  for (let i = 0; i < 15; i += 1) {
    list = m.appendMentionAttachment(list, `src/file-${i}.ts`);
  }
  assert.equal(list.length, m.MAX_COMPOSER_MENTIONS);
  assert.equal(m.formatAttachmentPromptPrefix(list), "");
  assert.deepEqual(m.toChatMessageAttachments(list), []);

  // 混排 command 与 mention，removeLastInlineTokenAttachment 按尾部顺序移除
  const mixed = [
    m.createCommandAttachment("swarm"),
    m.createMentionAttachment("README.md"),
    m.createCommandAttachment("plan"),
    m.createMentionAttachment("package.json")
  ].filter(Boolean);
  const afterPop1 = m.removeLastInlineTokenAttachment(mixed);
  assert.equal(afterPop1.length, 3);
  assert.equal(afterPop1[afterPop1.length - 1].kind, "command");
  assert.equal(afterPop1[afterPop1.length - 1].name, "plan");
  const afterPop2 = m.removeLastInlineTokenAttachment(afterPop1);
  assert.equal(afterPop2.length, 2);
  assert.equal(afterPop2[afterPop2.length - 1].kind, "mention");
  assert.equal(afterPop2[afterPop2.length - 1].path, "README.md");
});

test("inline tokens do not block quote/folder capacity and folder drops are routed safely", async () => {
  const m = await loadComposerAttachments();
  const pills = [
    ...["swarm", "plan", "learn", "compact", "btw"].map((n) => m.createCommandAttachment(n)),
    ...["README.md", "src/a.ts", "src/b.ts", "src/c.ts"].map((p) => m.createMentionAttachment(p))
  ].filter(Boolean);
  assert.equal(pills.length, 9);
  assert.equal(m.countRealAttachments(pills), 0);

  // 即使已有 9 个行内胶囊，仍可正常追加 quote 与 folder，直至真实附件达上限 8 个
  const withQuote = m.appendQuoteAttachment(pills, "selected lines from assistant");
  assert.equal(withQuote.length, 10);
  assert.equal(withQuote[withQuote.length - 1].kind, "quote");

  const folderPaths = Array.from({ length: 8 }, (_, idx) => `/repo/dir-${idx}`);
  const folderRes = m.appendFolderAttachments(withQuote, folderPaths, "zh");
  assert.equal(folderRes.added.length, 7);
  assert.equal(folderRes.errors.length, 1);

  // 真实附件满 8 个后，appendQuoteAttachment 应被阻止
  assert.equal(m.appendQuoteAttachment(folderRes.next, "overflow quote").length, folderRes.next.length);

  // DataTransfer 拖入文件夹条目应转为 folder 附件而非抛 readFileFailed
  const droppedFolderEntry = {
    kind: "file",
    webkitGetAsEntry: () => ({ isDirectory: true }),
    getAsFile: () => Object.assign(new File([], "docs"), { path: "D:\\repo\\docs" })
  };
  const droppedTextEntry = {
    kind: "file",
    webkitGetAsEntry: () => ({ isDirectory: false }),
    getAsFile: () => new File(["hello"], "note.txt", { type: "text/plain" })
  };
  const dropRes = await m.ingestDroppedDataTransfer(
    { items: [droppedFolderEntry, droppedTextEntry], files: [] },
    pills,
    "zh"
  );
  assert.deepEqual(dropRes.errors, []);
  assert.equal(dropRes.added.length, 2);
  assert.equal(dropRes.added[0].kind, "folder");
  assert.equal(dropRes.added[0].path, "D:\\repo\\docs");
  assert.equal(dropRes.added[1].kind, "file");
  assert.equal(dropRes.added[1].name, "note.txt");

  // 无本地路径的拖入文件夹应给出明确中文提示而非 readFileFailed
  const noPathDrop = await m.ingestDroppedDataTransfer(
    {
      items: [
        {
          kind: "file",
          webkitGetAsEntry: () => ({ isDirectory: true }),
          getAsFile: () => new File([], "orphan-dir")
        }
      ],
      files: []
    },
    [],
    "zh"
  );
  assert.equal(noPathDrop.added.length, 0);
  assert.ok(noPathDrop.errors[0].includes("orphan-dir"));
});

test("restoreComposerAttachmentsFromReplayPayload round-trips all attachment kinds and preserves existing independent attachments", async () => {
  const m = await loadComposerAttachments();
  const original = [
    {
      id: "orig-file",
      kind: "file",
      name: 'spec&"v1".txt',
      mimeType: "text/plain",
      size: 24,
      content: "line1\nline2 trailing\n",
      truncated: true
    },
    {
      id: "orig-ref",
      kind: "file-ref",
      name: "archive.zip",
      mimeType: "application/zip",
      size: 2048,
      path: "C:\\proj\\archive.zip",
      reason: "binary"
    },
    {
      id: "orig-folder",
      kind: "folder",
      name: "docs",
      path: 'C:\\proj\\docs "a&b"'
    },
    {
      id: "orig-quote",
      kind: "quote",
      name: "quoted",
      content: "quoted line 1\n</equaxis_quote> escaped"
    },
    {
      id: "orig-img",
      kind: "image",
      name: "shot.png",
      mimeType: "image/png",
      size: 3,
      data: "QUJD",
      previewUrl: "data:image/png;base64,QUJD"
    }
  ];

  const payload = {
    attachments: m.toChatMessageAttachments(original),
    images: m.extractPromptImages(original),
    promptPrefix: m.formatAttachmentPromptPrefix(original)
  };
  const restored = m.restoreComposerAttachmentsFromReplayPayload(payload);
  assert.equal(restored.length, 5);
  assert.equal(restored[0].kind, "file");
  assert.equal(restored[0].name, 'spec&"v1".txt');
  assert.equal(restored[0].content, "line1\nline2 trailing\n");
  assert.equal(restored[0].truncated, true);
  assert.equal(restored[1].kind, "file-ref");
  assert.equal(restored[1].path, "C:\\proj\\archive.zip");
  assert.equal(restored[1].reason, "binary");
  assert.equal(restored[2].kind, "folder");
  assert.equal(restored[2].path, 'C:\\proj\\docs "a&b"');
  assert.equal(restored[3].kind, "quote");
  assert.equal(restored[3].content, "quoted line 1\n</equaxis_quote> escaped");
  assert.equal(restored[4].kind, "image");
  assert.equal(restored[4].data, "QUJD");

  // Re-serializing restored attachments matches original promptPrefix verbatim
  assert.equal(m.formatAttachmentPromptPrefix(restored), payload.promptPrefix);

  // Merging preserves independent existing attachments and deduplicates identical ones
  const existing = [
    { ...restored[0], id: "dup-same-content" },
    {
      id: "keep-independent",
      kind: "file",
      name: "independent.md",
      mimeType: "text/markdown",
      size: 4,
      content: "keep"
    }
  ];
  const merged = m.mergeRestoredComposerAttachments(restored, existing);
  assert.equal(merged.length, 6);
  assert.ok(merged.some((a) => a.id === "keep-independent"));
  assert.equal(merged.filter((a) => a.name === 'spec&"v1".txt').length, 1);

  // Images-only payload without attachments array still restores image chips
  const imgOnly = m.restoreComposerAttachmentsFromReplayPayload({
    images: [{ type: "image", data: "WFlZ", mimeType: "image/jpeg", name: "photo.jpg" }]
  });
  assert.equal(imgOnly.length, 1);
  assert.equal(imgOnly[0].kind, "image");
  assert.equal(imgOnly[0].name, "photo.jpg");
  assert.equal(imgOnly[0].previewUrl, "data:image/jpeg;base64,WFlZ");

  // Counterexample 1: file-ref BEFORE inline file (both without path and with path) must never swallow /> or corrupt body
  const refBeforeInline = [
    {
      id: "ref-1",
      kind: "file-ref",
      name: "archive.zip",
      mimeType: "application/zip",
      size: 2048,
      path: "C:\\proj\\archive.zip",
      reason: "binary"
    },
    {
      id: "inline-1",
      kind: "file",
      name: "notes.txt",
      mimeType: "text/plain",
      size: 23,
      content: "CRITICAL_USER_BODY_1234"
    },
    {
      id: "ref-2",
      kind: "file-ref",
      name: "big.bin",
      mimeType: "application/octet-stream",
      size: 4096,
      path: "C:\\proj\\big.bin",
      reason: "binary"
    },
    {
      id: "inline-2",
      kind: "file",
      name: "app.ts",
      mimeType: "text/typescript",
      size: 32,
      path: "C:\\proj\\src\\app.ts",
      content: 'const ref = "<attached_file path=\\"x\\" />";'
    }
  ];
  const refBeforePayload = {
    attachments: m.toChatMessageAttachments(refBeforeInline),
    images: m.extractPromptImages(refBeforeInline),
    promptPrefix: m.formatAttachmentPromptPrefix(refBeforeInline)
  };
  const restoredOrder = m.restoreComposerAttachmentsFromReplayPayload(refBeforePayload);
  assert.equal(restoredOrder.length, 4, "file-ref 前置于内联文件时不得生成幽灵附件或丢正文");
  assert.equal(restoredOrder[0].kind, "file-ref");
  assert.equal(restoredOrder[0].name, "archive.zip");
  assert.equal(restoredOrder[1].kind, "file");
  assert.equal(restoredOrder[1].name, "notes.txt");
  assert.equal(restoredOrder[1].content, "CRITICAL_USER_BODY_1234");
  assert.equal(restoredOrder[2].kind, "file-ref");
  assert.equal(restoredOrder[2].name, "big.bin");
  assert.equal(restoredOrder[3].kind, "file");
  assert.equal(restoredOrder[3].name, "app.ts");
  assert.equal(restoredOrder[3].path, "C:\\proj\\src\\app.ts");
  assert.equal(restoredOrder[3].content, 'const ref = "<attached_file path=\\"x\\" />";');
  assert.equal(m.formatAttachmentPromptPrefix(restoredOrder), refBeforePayload.promptPrefix);

  // Counterexample 2: distinct same-length files/images sharing identical 64+ char prefix must NOT collide on merge
  const sharedHeader = "// " + "A".repeat(80) + "\n";
  const cfgA = {
    id: "cfg-a",
    kind: "file",
    name: "config.ts",
    mimeType: "text/typescript",
    size: sharedHeader.length + 18,
    content: `${sharedHeader}export const port = 8080;`
  };
  const cfgB = {
    id: "cfg-b",
    kind: "file",
    name: "config.ts",
    mimeType: "text/typescript",
    size: sharedHeader.length + 18,
    content: `${sharedHeader}export const port = 9090;`
  };
  const imgPrefix = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQ==";
  const imgA = {
    id: "img-a",
    kind: "image",
    name: "same.png",
    mimeType: "image/png",
    size: 120,
    data: `${imgPrefix}AAAA`,
    previewUrl: `data:image/png;base64,${imgPrefix}AAAA`
  };
  const imgB = {
    id: "img-b",
    kind: "image",
    name: "same.png",
    mimeType: "image/png",
    size: 120,
    data: `${imgPrefix}BBBB`,
    previewUrl: `data:image/png;base64,${imgPrefix}BBBB`
  };
  const mergedNoCollision = m.mergeRestoredComposerAttachments([cfgA, imgA], [cfgB, imgB]);
  assert.equal(mergedNoCollision.length, 4, "相同 64 字符前缀且等长的不同文件与图片绝不可误判重复丢弃");
  assert.ok(mergedNoCollision.some((a) => a.id === "cfg-b" && a.content.includes("9090")));
  assert.ok(mergedNoCollision.some((a) => a.id === "img-b" && a.data.endsWith("BBBB")));
});
