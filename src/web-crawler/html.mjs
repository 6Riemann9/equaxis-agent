import { normalizeVisitUrl } from "./ssrf.mjs";

export function compactWhitespace(text) {
  return String(text ?? "").replace(/\s+/g, " ").trim();
}

function stripHtmlTagsIteratively(raw, replacement = "") {
  let cur = String(raw ?? "");
  let prev;
  do {
    prev = cur;
    cur = cur.replace(/<[^>]+>/g, replacement);
  } while (cur !== prev);
  return cur;
}

function decodeCodePoint(value, fallback) {
  return Number.isInteger(value) && value >= 0 && value <= 0x10ffff
    ? String.fromCodePoint(value)
    : fallback;
}

const NAMED_HTML_ENTITIES = {
  nbsp: " ",
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  mdash: "—",
  ndash: "–",
  hellip: "…",
  copy: "©",
  reg: "®",
  trade: "™",
  laquo: "«",
  raquo: "»",
  lsquo: "‘",
  rsquo: "’",
  ldquo: "“",
  rdquo: "”",
  middot: "·",
  bull: "•",
  times: "×",
  divide: "÷",
  plusmn: "±",
  deg: "°",
  euro: "€",
  pound: "£",
  yen: "¥",
  cent: "¢"
};

export function decodeHtmlEntities(text) {
  return String(text ?? "").replace(
    /&(?:#(\d+)|#x([0-9a-f]+)|#39|(nbsp|amp|lt|gt|quot|apos|mdash|ndash|hellip|copy|reg|trade|laquo|raquo|lsquo|rsquo|ldquo|rdquo|middot|bull|times|divide|plusmn|deg|euro|pound|yen|cent));/gi,
    (match, dec, hex, named) => {
      if (dec !== undefined) return decodeCodePoint(Number(dec), match);
      if (hex !== undefined) return decodeCodePoint(Number.parseInt(hex, 16), match);
      if (named !== undefined) return NAMED_HTML_ENTITIES[named.toLowerCase()] ?? match;
      return "'";
    }
  );
}

function extractLinks(html, baseUrl) {
  const links = [];
  const seen = new Set();
  const pattern = /<a\b[^>]*?\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/gi;
  let match;
  while ((match = pattern.exec(html)) !== null) {
    const href = decodeHtmlEntities(match[1] ?? match[2] ?? match[3] ?? "").trim();
    if (!href || /^(?:javascript|mailto|tel|data|blob):/i.test(href)) continue;
    try {
      const link = normalizeVisitUrl(new URL(href, baseUrl));
      if (link.protocol !== "http:" && link.protocol !== "https:") continue;
      if (link.username || link.password) continue;
      const value = link.href;
      if (seen.has(value)) continue;
      seen.add(value);
      links.push(value);
    } catch {
      // catch-ok: 忽略网页抓取中畸形或非法超链接 URL
    }
  }
  return links;
}

function findNextTagBoundary(lower, token, fromIdx) {
  let cursor = fromIdx;
  while (cursor < lower.length) {
    const idx = lower.indexOf(token, cursor);
    if (idx === -1) return -1;
    const afterChar = lower[idx + token.length] ?? "";
    if (!afterChar || /[\s>/]/.test(afterChar)) {
      return idx;
    }
    cursor = idx + token.length;
  }
  return -1;
}

function stripHtmlTagBlock(source, tagName) {
  const lower = source.toLowerCase();
  const openToken = `<${tagName}`;
  const closeToken = `</${tagName}`;
  let out = "";
  let pos = 0;

  while (pos < source.length) {
    const start = findNextTagBoundary(lower, openToken, pos);
    if (start === -1) {
      out += source.slice(pos);
      break;
    }
    const openEnd = source.indexOf(">", start + openToken.length);
    if (openEnd === -1) {
      out += source.slice(pos);
      break;
    }
    const closeStart = findNextTagBoundary(lower, closeToken, openEnd + 1);
    if (closeStart === -1) {
      out += source.slice(pos, openEnd + 1);
      pos = openEnd + 1;
      continue;
    }
    const closeEnd = source.indexOf(">", closeStart + closeToken.length);
    if (closeEnd === -1) {
      out += source.slice(pos, closeStart);
      break;
    }
    out += `${source.slice(pos, start)} `;
    pos = closeEnd + 1;
  }
  return out;
}

function extractFirstTagBlock(source, tagName) {
  const lower = source.toLowerCase();
  const openToken = `<${tagName}`;
  const closeToken = `</${tagName}`;
  let cursor = 0;
  while (cursor < source.length) {
    const start = findNextTagBoundary(lower, openToken, cursor);
    if (start === -1) return "";
    const openEnd = source.indexOf(">", start + openToken.length);
    if (openEnd === -1) return "";
    const closeStart = findNextTagBoundary(lower, closeToken, openEnd + 1);
    if (closeStart === -1) return "";
    const inner = source.slice(openEnd + 1, closeStart);
    const plain = compactWhitespace(stripHtmlTagsIteratively(inner, " "));
    if (plain.length >= 200) return inner;
    cursor = closeStart + closeToken.length;
  }
  return "";
}

function extractMetaDescription(source) {
  const tags = source.match(/<meta\b[^>]*>/gi) ?? [];
  for (const tag of tags) {
    const nameMatch = tag.match(/\b(?:name|property)\s*=\s*(?:"([^"]*)"|'([^']*)')/i);
    const attrName = (nameMatch?.[1] ?? nameMatch?.[2] ?? "").toLowerCase();
    if (attrName !== "description" && attrName !== "og:description") continue;
    const contentMatch = tag.match(/\bcontent\s*=\s*(?:"([^"]*)"|'([^']*)')/i);
    const value = compactWhitespace(decodeHtmlEntities(contentMatch?.[1] ?? contentMatch?.[2] ?? ""));
    if (value) return value;
  }
  return "";
}

function formatLinkMarkdown(href, rawLabel, baseUrl) {
  const label = compactWhitespace(decodeHtmlEntities(stripHtmlTagsIteratively(rawLabel, " ")));
  if (!label) return "";
  try {
    const resolved = normalizeVisitUrl(new URL(decodeHtmlEntities(href).trim(), baseUrl));
    if (resolved.protocol !== "http:" && resolved.protocol !== "https:") return label;
    if (resolved.username || resolved.password) return label;
    return `[${label}](${resolved.href})`;
  } catch {
    // catch-ok: 非法链接仅保留纯文本标签
    return label;
  }
}

function htmlToMarkdown(bodyWithoutHeadNoise, baseUrl) {
  let cleaned = bodyWithoutHeadNoise;
  for (const tag of ["nav", "footer", "aside", "form", "iframe"]) {
    cleaned = stripHtmlTagBlock(cleaned, tag);
  }
  const preferred = extractFirstTagBlock(cleaned, "article") || extractFirstTagBlock(cleaned, "main") || cleaned;

  const fencedBlocks = [];
  let md = preferred.replace(/<pre\b([^>]*)>([\s\S]*?)<\/pre>/gi, (_full, attrs, inner) => {
    const langMatch = String(attrs ?? "").match(/language-([a-z0-9_+-]+)/i) ?? String(inner).match(/language-([a-z0-9_+-]+)/i);
    const lang = langMatch ? langMatch[1].toLowerCase() : "";
    const codeText = decodeHtmlEntities(stripHtmlTagsIteratively(inner, "")).replace(/^\n+|\n+$/g, "");
    const token = `\n\n@@EQUAXIS_PRE_${fencedBlocks.length}@@\n\n`;
    fencedBlocks.push(`\`\`\`${lang}\n${codeText}\n\`\`\``);
    return token;
  });

  md = md
    .replace(/<code\b[^>]*>([\s\S]*?)<\/code>/gi, (_full, inner) => {
      const inline = compactWhitespace(decodeHtmlEntities(stripHtmlTagsIteratively(inner, "")));
      return inline ? `\`${inline}\`` : "";
    })
    .replace(/<a\b[^>]*?\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))[^>]*>([\s\S]*?)<\/a>/gi, (_m, q1, q2, q3, inner) =>
      formatLinkMarkdown(q1 ?? q2 ?? q3 ?? "", inner, baseUrl)
    )
    .replace(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/gi, (_m, level, inner) => {
      const heading = compactWhitespace(decodeHtmlEntities(stripHtmlTagsIteratively(inner, " ")));
      return heading ? `\n\n${"#".repeat(Number(level))} ${heading}\n\n` : "\n\n";
    })
    .replace(/<blockquote\b[^>]*>([\s\S]*?)<\/blockquote>/gi, (_m, inner) => {
      const quote = compactWhitespace(decodeHtmlEntities(stripHtmlTagsIteratively(inner, " ")));
      return quote ? `\n\n> ${quote}\n\n` : "\n\n";
    })
    .replace(/<li\b[^>]*>/gi, "\n- ")
    .replace(/<\/li>/gi, "\n")
    .replace(/<hr\b[^>]*\/?>/gi, "\n\n---\n\n")
    .replace(/<br\b[^>]*\/?>/gi, "\n")
    .replace(/<t[dh]\b[^>]*>/gi, " | ")
    .replace(/<\/tr>/gi, "\n")
    .replace(/<\/?(?:p|div|section|article|header|main|table|thead|tbody|ul|ol|dl|dt|dd)\b[^>]*>/gi, "\n");
  md = stripHtmlTagsIteratively(md, " ");

  md = decodeHtmlEntities(md)
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n[ \t]+/g, "\n")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  return md.replace(/@@EQUAXIS_PRE_(\d+)@@/g, (_m, idx) => fencedBlocks[Number(idx)] ?? "").trim();
}

export function detectSpaShellHint(html, extractedText) {
  if (String(extractedText ?? "").trim().length >= 120) return "";
  const source = String(html ?? "");
  if (
    /<div\b[^>]*\bid\s*=\s*["'](?:root|app|__next|__nuxt)["']/i.test(source) ||
    /__NEXT_DATA__|__NUXT__|enable javascript|javascript is required/i.test(source)
  ) {
    return "正文极少且页面疑似前端 JS 渲染应用（SPA），如需完整内容建议改用 browser_action。";
  }
  return "";
}

export function extractHtmlContent(html, baseUrl) {
  const source = String(html ?? "");
  const titleMatch = source.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i);
  const title = compactWhitespace(decodeHtmlEntities(titleMatch?.[1] ?? ""));
  const description = extractMetaDescription(source);
  const links = extractLinks(source, baseUrl);
  let body = source.replace(/<!--[\s\S]*?-->/g, " ");
  for (const tag of ["script", "style", "noscript", "template", "svg"]) {
    body = stripHtmlTagBlock(body, tag);
  }
  const plainBody = stripHtmlTagsIteratively(
    body.replace(/<(?:br|p|div|section|article|header|footer|main|li|tr|h[1-6])\b[^>]*>/gi, "\n"),
    " "
  );
  const text = compactWhitespace(decodeHtmlEntities(plainBody));
  const markdown = htmlToMarkdown(body, baseUrl);
  return { title, description, text, markdown, links };
}
