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
  `equaxis-scroll-follow-test-${process.pid}`
);

let modPromise = null;
async function loadScrollFollow() {
  if (!modPromise) {
    modPromise = (async () => {
      fs.mkdirSync(cacheDir, { recursive: true });
      await build({
        entryPoints: [path.join(desktopRoot, "src", "renderer", "lib", "scroll-follow.ts")],
        outdir: cacheDir,
        outExtension: { ".js": ".mjs" },
        bundle: true,
        splitting: false,
        platform: "neutral",
        format: "esm",
        target: "node22",
        logLevel: "silent"
      });
      return await import(pathToFileURL(path.join(cacheDir, "scroll-follow.mjs")).href);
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

test("computeDistanceFromBottom, isNearBottom and canPauseAutoFollowOnUpwardWheel handle normal, unoverflowed, and clamped metrics", async () => {
  const { computeDistanceFromBottom, isNearBottom, canPauseAutoFollowOnUpwardWheel } =
    await loadScrollFollow();

  assert.equal(
    computeDistanceFromBottom({ scrollHeight: 1000, scrollTop: 776, clientHeight: 224 }),
    0
  );
  assert.equal(
    computeDistanceFromBottom({ scrollHeight: 200, scrollTop: 0, clientHeight: 224 }),
    0
  );
  assert.equal(
    computeDistanceFromBottom({ scrollHeight: 1000, scrollTop: 760, clientHeight: 224 }),
    16
  );

  assert.equal(
    isNearBottom({ scrollHeight: 1000, scrollTop: 752, clientHeight: 224 }, 24),
    true
  );
  assert.equal(
    isNearBottom({ scrollHeight: 1000, scrollTop: 751, clientHeight: 224 }, 24),
    false
  );

  assert.equal(
    canPauseAutoFollowOnUpwardWheel({ scrollHeight: 200, scrollTop: 0, clientHeight: 224 }, 48),
    false
  );
  assert.equal(
    canPauseAutoFollowOnUpwardWheel({ scrollHeight: 500, scrollTop: 0, clientHeight: 500 }, 48),
    false
  );
  assert.equal(
    canPauseAutoFollowOnUpwardWheel({ scrollHeight: 548, scrollTop: 0, clientHeight: 500 }, 48),
    false
  );
  assert.equal(
    canPauseAutoFollowOnUpwardWheel({ scrollHeight: 549, scrollTop: 49, clientHeight: 500 }, 48),
    true
  );
});

test("computeNextAutoFollowState handles programmatic scroll, upward scroll pause, content growth stay, and bottom resume", async () => {
  const { computeNextAutoFollowState } = await loadScrollFollow();

  // 程序性吸底触发 scroll 事件（即使当帧 scrollHeight 刚增长）不应误关闭跟随
  assert.equal(
    computeNextAutoFollowState({
      scrollHeight: 1200,
      scrollTop: 800,
      clientHeight: 224,
      currentFollow: true,
      prevScrollTop: 850,
      thresholdPx: 24,
      isProgrammatic: true
    }),
    true
  );

  // 用户向上滚动离开底部阈值 -> 暂停跟随
  assert.equal(
    computeNextAutoFollowState({
      scrollHeight: 1200,
      scrollTop: 900,
      clientHeight: 224,
      currentFollow: true,
      prevScrollTop: 976,
      thresholdPx: 24,
      isProgrammatic: false
    }),
    false
  );

  // 已暂停跟随时，流式思考继续向底部追加内容（scrollHeight 变大、scrollTop 不变）-> 保持暂停，不抢拉用户视口
  assert.equal(
    computeNextAutoFollowState({
      scrollHeight: 1800,
      scrollTop: 900,
      clientHeight: 224,
      currentFollow: false,
      prevScrollTop: 900,
      thresholdPx: 24,
      isProgrammatic: false
    }),
    false
  );

  // 用户向上滚动期间仅小幅向下查看但未回到底部 -> 仍保持暂停
  assert.equal(
    computeNextAutoFollowState({
      scrollHeight: 1800,
      scrollTop: 1200,
      clientHeight: 224,
      currentFollow: false,
      prevScrollTop: 900,
      thresholdPx: 24,
      isProgrammatic: false
    }),
    false
  );

  // 用户手动滚回底部 24px 阈值以内 -> 自动恢复跟随
  assert.equal(
    computeNextAutoFollowState({
      scrollHeight: 1800,
      scrollTop: 1560,
      clientHeight: 224,
      currentFollow: false,
      prevScrollTop: 1200,
      thresholdPx: 24,
      isProgrammatic: false
    }),
    true
  );
});

test("shiki sync cache and anti-bounce markdown/virtualizer guards hold", async () => {
  const shikiOut = path.join(cacheDir, "shiki.mjs");
  await build({
    entryPoints: [path.join(desktopRoot, "src", "renderer", "lib", "shiki.ts")],
    outfile: shikiOut,
    bundle: true,
    splitting: false,
    platform: "browser",
    format: "esm",
    target: "es2022",
    external: ["shiki", "shiki/*"],
    logLevel: "silent"
  });
  const shikiMod = await import(pathToFileURL(shikiOut).href);

  // 1. 纯文本或未标注语言代码块应同步立即返回 <pre class="shiki"> 且命中缓存
  const plain1 = shikiMod.highlightCodeToHtmlSync("line1\nline2", "text", "dark");
  const plain2 = shikiMod.highlightCodeToHtmlSync("line1\nline2", "text", "dark");
  const plainNoLang = shikiMod.highlightCodeToHtmlSync("hello", undefined, "light");
  assert.ok(plain1 && plain1.includes('<pre class="shiki"><code><span class="line">line1</span>'));
  assert.equal(plain1, plain2);
  assert.ok(plainNoLang && plainNoLang.includes('<pre class="shiki">'));

  // 2. CodeBlock 对齐 .equaxis-shiki pre.shiki 样式且使用 React.memo + 同步首帧状态
  const readRenderer = (relPath) =>
    fs.readFileSync(path.join(desktopRoot, "src", "renderer", "components", relPath), "utf8");
  const codeBlockSrc = readRenderer("CodeBlock.tsx");
  assert.equal(codeBlockSrc.includes("leading-[1.55]"), false, "CodeBlock fallback 不得与 pre.shiki 行高/字号错配");
  assert.ok(codeBlockSrc.includes("highlightCodeToHtmlSync"));
  assert.ok(codeBlockSrc.includes('<pre className="shiki">'));
  assert.ok(codeBlockSrc.includes("React.memo(CodeBlockComponent)"));

  // 3. ChatMarkdownContent 固定模块级映射，三大对话容器均不传内联 <Markdown components={{
  const mdSrc = readRenderer("ChatMarkdownContent.tsx");
  assert.ok(mdSrc.includes("export const MARKDOWN_REMARK_PLUGINS = [remarkGfm]"));
  assert.ok(mdSrc.includes("export const CHAT_MARKDOWN_COMPONENTS: Components"));
  assert.ok(mdSrc.includes("React.memo("));

  for (const paneName of ["ChatThreadPane.tsx", "ChatModeView.tsx", "SideChatPane.tsx"]) {
    const src = readRenderer(paneName);
    assert.equal(
      /<Markdown[\s\S]{0,160}components=\{\{/.test(src),
      false,
      `${paneName} 不得向 <Markdown> 传入内联 components={{}} 对象`
    );
  }

  // 4. 虚拟列表稳定性：getItemKey、paddingStart/End 与不依赖 stickToBottom/showScrollBottom
  const threadSrc = readRenderer("ChatThreadPane.tsx");
  const chatModeSrc = readRenderer("ChatModeView.tsx");
  assert.ok(threadSrc.includes("getItemKey: (index) => displayItems[index]?.id ?? index"));
  assert.ok(threadSrc.includes("paddingStart: 16") && threadSrc.includes("paddingEnd: 16"));
  assert.ok(threadSrc.includes("canPauseAutoFollowOnUpwardWheel"));
  assert.ok(threadSrc.includes("isNearBottom("));
  assert.ok(threadSrc.includes("React.memo("));
  assert.equal(threadSrc.includes("[messages, stickToBottom, virtualizer]"), false);

  assert.ok(chatModeSrc.includes("getItemKey: (index) => displayItems[index]?.id ?? index"));
  assert.ok(chatModeSrc.includes("paddingStart: 32") && chatModeSrc.includes("paddingEnd: 32"));
  assert.ok(chatModeSrc.includes("canPauseAutoFollowOnUpwardWheel"));
  assert.ok(chatModeSrc.includes("isNearBottom("));
  assert.ok(chatModeSrc.includes("React.memo("));
  assert.equal(chatModeSrc.includes("[messages, showScrollBottom, virtualizer]"), false);
});
