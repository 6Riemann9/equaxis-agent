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
