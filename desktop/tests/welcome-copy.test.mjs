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
  `equaxis-welcome-copy-test-${process.pid}`
);

let modPromise = null;
async function loadWelcomeCopy() {
  if (!modPromise) {
    modPromise = (async () => {
      fs.mkdirSync(cacheDir, { recursive: true });
      await build({
        entryPoints: [path.join(desktopRoot, "src", "renderer", "lib", "welcome-copy.ts")],
        outdir: cacheDir,
        outExtension: { ".js": ".mjs" },
        bundle: true,
        splitting: false,
        platform: "neutral",
        format: "esm",
        target: "node22",
        logLevel: "silent"
      });
      return await import(pathToFileURL(path.join(cacheDir, "welcome-copy.mjs")).href);
    })();
  }
  return await modPromise;
}

after(() => {
  try {
    fs.rmSync(cacheDir, { recursive: true, force: true });
  } catch {
    // catch-ok: 测试进程结束清理临时 esbuild 缓存目录时失败可安全忽略。
  }
});

test("resolveDayPeriod 准确覆盖四个时段及所有整点/分钟边界", async () => {
  const { resolveDayPeriod } = await loadWelcomeCopy();

  const at = (h, m) => new Date(2026, 5, 1, h, m, 0, 0);
  assert.equal(resolveDayPeriod(at(4, 59)), "lateNight");
  assert.equal(resolveDayPeriod(at(5, 0)), "morning");
  assert.equal(resolveDayPeriod(at(11, 59)), "morning");
  assert.equal(resolveDayPeriod(at(12, 0)), "afternoon");
  assert.equal(resolveDayPeriod(at(17, 59)), "afternoon");
  assert.equal(resolveDayPeriod(at(18, 0)), "evening");
  assert.equal(resolveDayPeriod(at(22, 59)), "evening");
  assert.equal(resolveDayPeriod(at(23, 0)), "lateNight");
  assert.equal(resolveDayPeriod(at(0, 15)), "lateNight");
});

test("WELCOME_GREETINGS 覆盖全模式全时段双语且不包含旧默认套话", async () => {
  const { WELCOME_GREETINGS } = await loadWelcomeCopy();
  const forbidden = [/今天想探讨点什么/, /今天打算构建什么/, /How can I help you today/, /What are we building/];

  for (const mode of ["chat", "code"]) {
    for (const period of ["morning", "afternoon", "evening", "lateNight"]) {
      for (const locale of ["zh", "en"]) {
        const list = WELCOME_GREETINGS[mode][period][locale];
        assert.ok(Array.isArray(list) && list.length >= 3, `${mode}.${period}.${locale} 候选应 >= 3 句`);
        for (const phrase of list) {
          assert.equal(typeof phrase, "string");
          assert.ok(phrase.trim().length >= 4, `文案过短: ${phrase}`);
          for (const pat of forbidden) {
            assert.doesNotMatch(phrase, pat);
          }
        }
      }
    }
  }
});

test("pickWelcomeGreeting 同会话保持稳定，新建不同会话可轮换覆盖全部候选", async () => {
  const { WELCOME_GREETINGS, pickWelcomeGreeting } = await loadWelcomeCopy();

  for (const mode of ["chat", "code"]) {
    for (const period of ["morning", "afternoon", "evening", "lateNight"]) {
      for (const locale of ["zh", "en"]) {
        const pool = WELCOME_GREETINGS[mode][period][locale];
        // 1) 同会话反复调用结果一致
        const first = pickWelcomeGreeting({ mode, locale, period, sessionId: "session-stable-01" });
        const second = pickWelcomeGreeting({ mode, locale, period, sessionId: "session-stable-01" });
        assert.equal(first, second);
        assert.ok(pool.includes(first));

        // 2) 多个不同会话覆盖该时段全部候选句子
        const seen = new Set();
        for (let i = 0; i < 64; i += 1) {
          seen.add(pickWelcomeGreeting({ mode, locale, period, sessionId: `sess-${i}` }));
        }
        assert.equal(seen.size, pool.length, `${mode}.${period}.${locale} 未覆盖全部分句: ${[...seen].join(" | ")}`);
      }
    }
  }
});

test("getWelcomePlaceholder 与 i18n.ts、ChatModeView.tsx、ChatThreadPane.tsx 文案对齐", async () => {
  const { getWelcomePlaceholder } = await loadWelcomeCopy();
  const zhChatSrc = fs.readFileSync(
    path.join(desktopRoot, "src", "renderer", "lib", "locales", "zh", "chat.ts"),
    "utf8"
  );
  const enChatSrc = fs.readFileSync(
    path.join(desktopRoot, "src", "renderer", "lib", "locales", "en", "chat.ts"),
    "utf8"
  );
  const chatViewSrc = fs.readFileSync(path.join(desktopRoot, "src", "renderer", "components", "ChatModeView.tsx"), "utf8");
  const codeViewSrc = fs.readFileSync(path.join(desktopRoot, "src", "renderer", "components", "ChatThreadPane.tsx"), "utf8");

  assert.equal(getWelcomePlaceholder("chat", "zh"), "说个想法，或者随便聊聊…");
  assert.equal(getWelcomePlaceholder("chat", "en"), "Share a thought, or start anywhere…");
  assert.equal(getWelcomePlaceholder("code", "zh"), "描述改动，@ 引用文件，/ 调用命令…");
  assert.equal(getWelcomePlaceholder("code", "en"), "Describe a change, @ for files, / for commands…");

  assert.ok(zhChatSrc.includes(getWelcomePlaceholder("code", "zh")));
  assert.ok(enChatSrc.includes(getWelcomePlaceholder("code", "en")));

  assert.match(chatViewSrc, /pickSessionWelcomeGreeting/);
  assert.match(chatViewSrc, /useDayPeriod/);
  assert.doesNotMatch(chatViewSrc, /今天想探讨点什么|How can I help you today/);

  assert.match(codeViewSrc, /pickSessionWelcomeGreeting/);
  assert.match(codeViewSrc, /useDayPeriod/);
  assert.doesNotMatch(codeViewSrc, /今天打算构建什么|What are we building/);

  assert.match(chatViewSrc, /data-testid="welcome-brand-logo"/);
  assert.match(codeViewSrc, /data-testid="welcome-brand-logo"/);
  assert.match(chatViewSrc, /<EquaxisMark className="h-10 w-10" \/>/);
  assert.match(codeViewSrc, /<EquaxisMark className="h-10 w-10" \/>/);
  assert.doesNotMatch(chatViewSrc, /h-11 w-11 items-center justify-center rounded-2xl bg-\[var\(--accent-soft\)\]/);
});

test("pickSessionWelcomeGreeting 防连撞：连续新建会话相邻不重复且历史会话稳定锁定", async () => {
  const { WELCOME_GREETINGS, createGreetingRotationTracker, pickSessionWelcomeGreeting } = await loadWelcomeCopy();
  const tracker = createGreetingRotationTracker();
  const seen = [];

  for (let i = 0; i < 6; i += 1) {
    const picked = pickSessionWelcomeGreeting(
      { mode: "code", locale: "zh", period: "evening", sessionId: `new-sess-${i}` },
      tracker
    );
    seen.push(picked);
    if (i > 0) {
      assert.notEqual(picked, seen[i - 1], `第 ${i} 次新建与前一次重复: ${picked}`);
    }
  }

  // 前 3 次新建必覆盖 evening 全部 3 句
  const pool = WELCOME_GREETINGS.code.evening.zh;
  assert.equal(new Set(seen.slice(0, pool.length)).size, pool.length);

  // 切回已存在会话仍保持原来锁定的文案，并且跨中英文保持索引同步
  const replayFirst = pickSessionWelcomeGreeting(
    { mode: "code", locale: "zh", period: "evening", sessionId: "new-sess-0" },
    tracker
  );
  assert.equal(replayFirst, seen[0]);
});
