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
