# Equaxis PA Relay (Cloudflare Workers Free · 亚太边缘低延迟中继)

免费版 **Cloudflare Workers + SQLite Durable Objects (`locationHint: "apac"`)** 实现，空闲通过 WebSocket Hibernation API 自动休眠，零计费消耗，支持：
- 多机实时在线影子状态缓存（打开手机 PWA `< 80ms` 秒渲染）
- 80ms 帧合并流式输出透传（每天 10 万免费消息额度轻松用不完）
- 离线电脑待办队列持久化（开机连网后一键/自动续跑）
- 确定性 HMAC-SHA256 审批签名透传（不经由 LLM）

## 三步免费部署上线（需已注册 Cloudflare 免费账号）

```bash
cd relay
npm install
npx wrangler secret put RELAY_TOKEN   # 输入你自定义的 eqpa_... 长密钥（或粘贴 equaxis pa relay 生成的 token）
npx wrangler deploy
```

部署后会获得一个 `https://equaxis-pa-relay.<你的子域>.workers.dev` 地址（也可在 Cloudflare Dashboard 绑定自己的自定义域名）。

## 接入多台 Equaxis 机器

在家里电脑、公司电脑或云服务器上各自执行一次配对与上线：

```bash
node scripts/equaxis.mjs pa link --relay https://你的relay域名 --token 你的RELAY_TOKEN --name home-win
node scripts/equaxis.mjs pa connect
```

## 安全接入手机 PWA / Android 客户端（推荐一次性 6 位配对码）

推荐使用**一次性 6 位配对码或扫码配对**为每台移动设备签发独立 `deviceToken`（支持单设备随时吊销）：

1. 在已连接该 Relay 的 Equaxis Desktop（「设置 → 远程控制」）发起配对，生成 5 分钟有效（输错 5 次作废）的 6 位数字配对码与不含长期密钥的 `#pair=<pairId>` 链接/二维码。
2. 手机浏览器（建议 Edge / Safari 打开并「添加到主屏幕」）或 Equaxis Android 客户端扫码或打开 `https://你的relay域名` 并输入 6 位配对码发起申领。
3. 在电脑端核对 4 位核验码并批准后，中继签发绑定该设备的独立 `deviceToken` 即可遥控全部已接入机器。

> **安全提示**：`RELAY_TOKEN` 仅用于中继管理员与电脑节点配置，**切勿**将其拼接在 URL、二维码、浏览器历史或分享链接中，避免主密钥通过地址栏、截图或日志意外泄露。
