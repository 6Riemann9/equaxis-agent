import type { MascotFrame, MascotRemark, MascotSettings } from "../shared/mascot.js";

type Mode = MascotSettings["chatter"];
type Pair = readonly [zh: string, en: string];

const lines: Record<MascotRemark, Pair[]> = {
  working: [
    ["这轮我帮你盯着，先喝口水？", "I’ll keep watch. Water break?"],
    ["我在看进度，有事叫你。", "I’ll keep an eye on this one."]
  ],
  reply: [
    ["回复来啦，先看结论吧。", "The reply is coming in."],
    ["开始写回复了，稍等一小会儿。", "Writing the reply now."]
  ],
  read: [
    ["正在翻文件，找找线索。", "Looking through the files."],
    ["在读代码，先摸清来龙去脉。", "Tracing how the code fits."]
  ],
  edit: [
    ["开始改了！待会儿一起看差异。", "Editing now. Let’s check the diff later."],
    ["动笔啦，别忘了边界情况。", "Editing now. Mind the edge cases!"]
  ],
  test: [
    ["测试跑起来啦，我帮你盯着。", "Tests are running. I’m on watch."],
    ["在跑测试。出错先看第一条。", "Testing now. Check the first failure."]
  ],
  build: [["项目检查中，留意报错位置哦。", "Checking the project. Watch for errors."]],
  command: [["终端在忙，等它跑完再看结果。", "Waiting on the terminal."]],
  approval: [["等你点头啦，先看清操作范围。", "Approval needed. Check the scope."]],
  question: [["有个问题等你回答，回来看看？", "There’s a question for you."]],
  plan: [["计划写好了，等你过目。", "The plan needs your review."]],
  done: [
    ["这轮回复好了，回来看看？", "Reply ready. Take a look?"],
    ["叮，结果出来啦！", "Your reply is ready!"]
  ],
  review: [
    ["这轮改完啦，来看看差异？", "Edits ready. Check the diff?"],
    ["改动已写好，提交前再瞄一眼。", "Review the edits before committing."]
  ],
  issue: [["这轮有报错，回去看看详情吧。", "An error came up. Check the details."]],
  preview: [
    ["我在呢。写代码时帮你盯进度！", "I’m here! I’ll watch the progress."],
    ["等你确认时，我会冒个泡。", "I’ll pop up for approvals."],
    ["你专心写，我帮你看着测试。", "You code. I’ll watch the tests."]
  ]
};

const important = new Set<MascotRemark>(["approval", "question", "plan", "issue", "done", "review"]);
const isWaiting = (kind: MascotRemark) => kind === "approval" || kind === "question" || kind === "plan";

// Only one pending utterance. A newer phase always supersedes a stale tip.
export class MascotSpeech {
  private timer?: ReturnType<typeof setTimeout>;
  private lastTip = -Infinity;
  private counters = new Map<MascotRemark, number>();
  private current?: { kind: MascotRemark; index: number };
  private mode: Mode = "off";

  constructor(private readonly redraw: () => void) {}

  configure(mode: Mode) {
    if (this.mode === mode) return;
    this.mode = mode;
    this.clear();
  }

  clear() {
    clearTimeout(this.timer);
    this.current = undefined;
  }

  bubble(locale: MascotFrame["locale"]) {
    if (!this.current) return null;
    const { kind, index } = this.current;
    return { kind, text: lines[kind][index][locale === "zh" ? 0 : 1] };
  }

  say(kind: MascotRemark | null) {
    const wasVisible = Boolean(this.current);
    this.clear();
    if (!kind || this.mode === "off") {
      if (wasVisible) this.redraw();
      return;
    }
    const priority = important.has(kind) || kind === "preview";
    if (!priority && wasVisible) this.redraw();
    if (!priority && this.mode === "important") return;

    const show = () => {
      if (!priority) this.lastTip = Date.now();
      const index = (this.counters.get(kind) ?? 0) % lines[kind].length;
      this.counters.set(kind, index + 1);
      this.current = { kind, index };
      this.redraw();
      this.timer = setTimeout(() => {
        this.current = undefined;
        this.redraw();
      }, isWaiting(kind) ? 9000 : 5200);
    };
    if (priority) {
      show();
      return;
    }
    // Skip fleeting tool calls. A stable phase can speak once the cooldown ends.
    const cooldown = this.mode === "chatty" ? 8000 : 24000;
    const debounce = kind === "working" ? 2200 : 600;
    this.timer = setTimeout(show, Math.max(debounce, this.lastTip + cooldown - Date.now()));
  }
}
