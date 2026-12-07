import { normalizeVisitUrl } from "./ssrf.mjs";

export function compactWhitespace(text) {
  return String(text ?? "").replace(/\s+/g, " ").trim();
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
  apos: "'"
};

function decodeHtmlEntities(text) {
  return String(text ?? "").replace(
    /&(?:#(\d+)|#x([0-9a-f]+)|#39|(nbsp|amp|lt|gt|quot|apos));/gi,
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

export function extractHtmlContent(html, baseUrl) {
  const source = String(html ?? "");
  const titleMatch = source.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i);
  const title = compactWhitespace(decodeHtmlEntities(titleMatch?.[1] ?? ""));
  const links = extractLinks(source, baseUrl);
  let body = source.replace(/<!--[\s\S]*?-->/g, " ");
  for (const tag of ["script", "style", "noscript", "template", "svg"]) {
    body = stripHtmlTagBlock(body, tag);
  }
  body = body
    .replace(/<(?:br|p|div|section|article|header|footer|main|li|tr|h[1-6])\b[^>]*>/gi, "\n")
    .replace(/<[^>]+>/g, " ");
  const text = compactWhitespace(decodeHtmlEntities(body));
  return { title, text, links };
}
