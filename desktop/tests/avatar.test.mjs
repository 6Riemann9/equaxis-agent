import assert from "node:assert/strict";
import test from "node:test";
import { loadRendererLibModule } from "./load-main.mjs";

const {
  MAX_AVATAR_DATA_URL_LENGTH,
  formatAvatarInitials,
  isAvatarImageDataUrl
} = await loadRendererLibModule("avatar");

test("isAvatarImageDataUrl 严格放行安全栅格图片 Data URL 并拒绝 SVG/超长/非法值", () => {
  assert.equal(
    isAvatarImageDataUrl("data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="),
    true
  );
  assert.equal(isAvatarImageDataUrl("data:image/jpeg;base64,/9j/4AAQSkZJRg=="), true);
  assert.equal(isAvatarImageDataUrl("data:image/webp;base64,UklGRh4AAABXRUJQ"), true);
  assert.equal(isAvatarImageDataUrl("data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw=="), true);

  assert.equal(isAvatarImageDataUrl("data:image/svg+xml;base64,PHN2Zz4="), false);
  assert.equal(isAvatarImageDataUrl("data:text/html;base64,PHNjcmlwdD4="), false);
  assert.equal(isAvatarImageDataUrl("https://example.com/a.png"), false);
  assert.equal(isAvatarImageDataUrl("EQ"), false);
  assert.equal(isAvatarImageDataUrl(""), false);
  assert.equal(isAvatarImageDataUrl(`data:image/png;base64,${"A".repeat(MAX_AVATAR_DATA_URL_LENGTH)}`), false);
});

test("formatAvatarInitials 支持中英文、Emoji 代理对以及图片 Data URL 回退昵称", () => {
  assert.equal(formatAvatarInitials("ada", "Ignored"), "AD");
  assert.equal(formatAvatarInitials("黎明", "Ignored"), "黎明");
  // 不破坏完整 Emoji 代理对
  assert.equal(formatAvatarInitials("🚀🤖🔥", ""), "🚀🤖");
  // 图片 Data URL 自动回退显示名称或默认 EQ
  assert.equal(
    formatAvatarInitials("data:image/png;base64,AAAA", "Riemann"),
    "RI"
  );
  assert.equal(formatAvatarInitials("data:image/png;base64,AAAA", ""), "EQ");
  assert.equal(formatAvatarInitials("", ""), "EQ");
});
