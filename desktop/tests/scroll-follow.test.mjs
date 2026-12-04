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

test("computeDistanceFromBottom and isNearBottom handle normal, unoverflowed, and clamped metrics", async () => {
  const { computeDistanceFromBottom, isNearBottom } = await loadScrollFollow();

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
