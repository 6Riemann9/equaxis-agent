import type { DesktopTtsSettings } from "@shared/protocol";

export const DEFAULT_CLIENT_TTS_SETTINGS: DesktopTtsSettings = {
  enabled: true,
  autoRead: true,
  endpoint: "http://127.0.0.1:8881",
  voice: "小e",
  useIcl: true,
  temperature: 0.8
};

/** 归一化客户端 TTS 设置，补全缺失字段并限幅温度参数。 */
export function normalizeTtsSettings(raw?: Partial<DesktopTtsSettings> | null): DesktopTtsSettings {
  const endpoint =
    typeof raw?.endpoint === "string"
      ? raw.endpoint.trim().replace(/\/+$/, "")
      : DEFAULT_CLIENT_TTS_SETTINGS.endpoint;
  const voice =
    typeof raw?.voice === "string" && raw.voice.trim()
      ? raw.voice.trim()
      : DEFAULT_CLIENT_TTS_SETTINGS.voice;
  const rawTemp = Number(raw?.temperature);
  const temperature = Number.isFinite(rawTemp)
    ? Math.round(Math.max(0.2, Math.min(1.5, rawTemp)) * 100) / 100
    : DEFAULT_CLIENT_TTS_SETTINGS.temperature;

  return {
    enabled: typeof raw?.enabled === "boolean" ? raw.enabled : DEFAULT_CLIENT_TTS_SETTINGS.enabled,
    autoRead: typeof raw?.autoRead === "boolean" ? raw.autoRead : DEFAULT_CLIENT_TTS_SETTINGS.autoRead,
    endpoint,
    voice,
    useIcl: typeof raw?.useIcl === "boolean" ? raw.useIcl : DEFAULT_CLIENT_TTS_SETTINGS.useIcl,
    temperature
  };
}

/** 清洗待朗读片段：提取 Markdown 链接文字、剔除 URL/格式符号，无可读文字时返回空串。 */
export function cleanSpeechSegment(raw: string): string {
  if (!raw) return "";
  const cleaned = raw
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/https?:\/\/[^\s)\]>}]+/gi, " ")
    .replace(/^\s*[-*•+]\s+/gm, " ")
    .replace(/^\s*>\s*/gm, " ")
    .replace(/[`*_~#|]+/g, " ")
    .replace(/\r?\n+/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  if (!cleaned || !/[\u4e00-\u9fffA-Za-z0-9]/.test(cleaned)) {
    return "";
  }
  return cleaned;
}

const STRONG_END_CHARS = new Set(["。", "！", "？", "!", "?", "；", ";", "\n"]);
const SOFT_PAUSE_CHARS = new Set(["，", ",", "：", ":", "、"]);

function trailingPartialPrefixLen(text: string, targetLower: string): number {
  const lower = text.toLowerCase();
  const maxCheck = Math.min(lower.length, targetLower.length - 1);
  for (let len = maxCheck; len >= 1; len -= 1) {
    if (lower.endsWith(targetLower.slice(0, len))) {
      return len;
    }
  }
  return 0;
}

function findNextEndDot(text: string, start: number): number {
  for (let i = start; i < text.length; i += 1) {
    if (text[i] !== ".") continue;
    const prev = i > 0 ? text[i - 1] : "";
    const next = i + 1 < text.length ? text[i + 1] : "";
    // 跳过数字版本号/小数点及省略号内部点号
    if (/\d/.test(prev) && /\d/.test(next)) continue;
    if (next === "." || prev === ".") continue;
    if (i + 1 < text.length && !/[A-Za-z0-9./_-]/.test(next)) {
      return i;
    }
  }
  return -1;
}

/**
 * 流式语音分句缓冲器：跨增量边界过滤 `<think>...</think>` 与 ```` ```...``` ```` 代码块，
 * 并结合首句短逗号预切和标点切句，将 TTFA 控制在百毫秒级。
 */
export class TtsSentenceBuffer {
  private rawBuf = "";
  private textBuf = "";
  private inThink = false;
  private inCodeFence = false;
  private emittedCount = 0;

  push(delta: string): string[] {
    if (!delta) return [];
    this.rawBuf += delta;
    this.consumeRaw(false);
    return this.extractSentences(false);
  }

  flush(): string[] {
    this.consumeRaw(true);
    const out = this.extractSentences(true);
    const tail = cleanSpeechSegment(this.textBuf);
    this.reset();
    if (tail) {
      out.push(tail);
    }
    return out;
  }

  reset(): void {
    this.rawBuf = "";
    this.textBuf = "";
    this.inThink = false;
    this.inCodeFence = false;
    this.emittedCount = 0;
  }

  private consumeRaw(isFlush: boolean): void {
    let pos = 0;
    const src = this.rawBuf;
    const lower = src.toLowerCase();

    while (pos < src.length) {
      if (this.inThink) {
        const closeIdx = lower.indexOf("</think>", pos);
        if (closeIdx >= 0) {
          this.inThink = false;
          pos = closeIdx + 8;
          continue;
        }
        if (!isFlush) {
          const keep = trailingPartialPrefixLen(src.slice(pos), "</think>");
          this.rawBuf = keep > 0 ? src.slice(src.length - keep) : "";
        } else {
          this.rawBuf = "";
        }
        return;
      }

      if (this.inCodeFence) {
        const closeIdx = src.indexOf("```", pos);
        if (closeIdx >= 0) {
          this.inCodeFence = false;
          this.textBuf += " ";
          pos = closeIdx + 3;
          continue;
        }
        if (!isFlush) {
          const keep = trailingPartialPrefixLen(src.slice(pos), "```");
          this.rawBuf = keep > 0 ? src.slice(src.length - keep) : "";
        } else {
          this.rawBuf = "";
        }
        return;
      }

      const thinkIdx = lower.indexOf("<think>", pos);
      const fenceIdx = src.indexOf("```", pos);
      let nextIdx = -1;
      let nextKind: "think" | "fence" | null = null;
      if (thinkIdx >= 0 && (fenceIdx < 0 || thinkIdx < fenceIdx)) {
        nextIdx = thinkIdx;
        nextKind = "think";
      } else if (fenceIdx >= 0) {
        nextIdx = fenceIdx;
        nextKind = "fence";
      }

      if (nextIdx >= 0 && nextKind) {
        if (nextIdx > pos) {
          this.textBuf += src.slice(pos, nextIdx);
        }
        if (nextKind === "think") {
          this.inThink = true;
          pos = nextIdx + 7;
        } else {
          this.inCodeFence = true;
          pos = nextIdx + 3;
        }
        continue;
      }

      const rest = src.slice(pos);
      if (!isFlush) {
        const keepThink = trailingPartialPrefixLen(rest, "<think>");
        const keepFence = trailingPartialPrefixLen(rest, "```");
        const keep = Math.max(keepThink, keepFence);
        const safeEnd = src.length - keep;
        if (safeEnd > pos) {
          this.textBuf += src.slice(pos, safeEnd);
        }
        this.rawBuf = keep > 0 ? src.slice(safeEnd) : "";
      } else {
        this.textBuf += rest;
        this.rawBuf = "";
      }
      return;
    }

    this.rawBuf = "";
  }

  private extractSentences(isFlush: boolean): string[] {
    const out: string[] = [];

    while (this.textBuf.length > 0) {
      // 流式模式下若末尾存在尚未闭合的 Markdown 链接、Fish 内联标签或 URL，暂缓切分
      if (
        !isFlush &&
        this.textBuf.length < 180 &&
        /(?:\[[^\]]+\]\([^)]*|\[[^\]\r\n]*|https?:\/\/[^\s)\]>}]*)$/.test(this.textBuf)
      ) {
        break;
      }

      const urlRanges: Array<[number, number]> = [];
      for (const m of this.textBuf.matchAll(/https?:\/\/[^\s)\]>}]+/gi)) {
        if (m.index !== undefined) {
          urlRanges.push([m.index, m.index + m[0].length]);
        }
      }
      const tagRanges: Array<[number, number]> = [];
      for (const m of this.textBuf.matchAll(/\[[^\]\r\n]{1,80}\](?!\()/g)) {
        if (m.index !== undefined) {
          tagRanges.push([m.index, m.index + m[0].length]);
        }
      }
      // 保护 Irodori 尖括号标签（如 <whisper>、</whisper>）及短期未闭合作用域内的软停顿逗号不被劈断
      const scopeTokenRanges: Array<[number, number]> = [];
      const scopeInnerRanges: Array<[number, number]> = [];
      const openScopeStack: Array<{ name: string; start: number }> = [];
      for (const m of this.textBuf.matchAll(/<\/?(whisper|soft|emphasis|slow|fast|stress|forceful)>/gi)) {
        if (m.index === undefined) continue;
        const tokenStart = m.index;
        const tokenEnd = tokenStart + m[0].length;
        const tagName = m[1]!.toLowerCase();
        scopeTokenRanges.push([tokenStart, tokenEnd]);
        if (m[0].startsWith("</")) {
          for (let k = openScopeStack.length - 1; k >= 0; k -= 1) {
            if (openScopeStack[k]!.name === tagName) {
              const opened = openScopeStack.splice(k, 1)[0]!;
              scopeInnerRanges.push([opened.start, tokenEnd]);
              break;
            }
          }
        } else {
          openScopeStack.push({ name: tagName, start: tokenStart });
        }
      }
      if (!isFlush && this.textBuf.length < 90) {
        for (const opened of openScopeStack) {
          scopeInnerRanges.push([opened.start, this.textBuf.length]);
        }
      }

      const inProtectedRange = (pos: number) =>
        urlRanges.some(([start, end]) => pos >= start && pos < end) ||
        tagRanges.some(([start, end]) => pos >= start && pos < end) ||
        scopeTokenRanges.some(([start, end]) => pos >= start && pos < end);
      const inSoftPauseProtectedRange = (pos: number) =>
        inProtectedRange(pos) ||
        scopeInnerRanges.some(([start, end]) => end - start <= 90 && pos >= start && pos < end);

      let cutIdx = -1;

      for (let i = 0; i < this.textBuf.length; i += 1) {
        if (inProtectedRange(i)) continue;
        if (STRONG_END_CHARS.has(this.textBuf[i]!)) {
          cutIdx = i + 1;
          break;
        }
      }

      if (cutIdx < 0) {
        let searchFrom = 0;
        while (searchFrom < this.textBuf.length) {
          const dotIdx = findNextEndDot(this.textBuf, searchFrom);
          if (dotIdx < 0) break;
          if (!inProtectedRange(dotIdx)) {
            cutIdx = dotIdx + 1;
            break;
          }
          searchFrom = dotIdx + 1;
        }
      }

      // 首句在达到 14 字符时允许按软停顿切分以降低首音延迟，后续句按 28 字符平衡连贯性
      if (cutIdx < 0) {
        const minLen = this.emittedCount === 0 ? 14 : 28;
        const minCommaIdx = this.emittedCount === 0 ? 6 : 12;
        if (this.textBuf.length >= minLen) {
          for (let i = minCommaIdx; i < this.textBuf.length; i += 1) {
            if (inSoftPauseProtectedRange(i)) continue;
            const ch = this.textBuf[i]!;
            if (!SOFT_PAUSE_CHARS.has(ch)) continue;
            if (ch === ":" && /\d/.test(this.textBuf[i - 1] ?? "") && /\d/.test(this.textBuf[i + 1] ?? "")) {
              continue;
            }
            cutIdx = i + 1;
            break;
          }
        }
      }

      if (cutIdx < 0 && this.textBuf.length >= 90) {
        const spaceIdx = this.textBuf.lastIndexOf(" ", 90);
        cutIdx = spaceIdx >= 45 ? spaceIdx + 1 : 90;
        const hitTag = tagRanges.find(([start, end]) => cutIdx > start && cutIdx < end);
        if (hitTag) {
          cutIdx = hitTag[0] > 0 ? hitTag[0] : hitTag[1];
        }
      }

      if (cutIdx <= 0) break;

      // 若切句标点后紧跟 Irodori 闭合作用域标签（如 </whisper>、</soft>），将其一并划入本句避免孤立切分
      const closeTagMatch = this.textBuf.slice(cutIdx).match(/^<\/[A-Za-z]+>/);
      if (closeTagMatch) {
        cutIdx += closeTagMatch[0].length;
      }

      const rawSlice = this.textBuf.slice(0, cutIdx);
      this.textBuf = this.textBuf.slice(cutIdx);
      const cleaned = cleanSpeechSegment(rawSlice);
      if (cleaned) {
        out.push(cleaned);
        this.emittedCount += 1;
      }
    }

    return out;
  }
}

/** 将完整助手回复切分为适合连续流式合成的自然短句数组。 */
export function splitTextForSpeech(text: string): string[] {
  if (!text || !text.trim()) return [];
  const buffer = new TtsSentenceBuffer();
  const list = buffer.push(text);
  list.push(...buffer.flush());
  return list;
}
