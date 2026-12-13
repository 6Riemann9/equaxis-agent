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

然后手机浏览器（建议 Edge / Safari 打开并「添加到主屏幕」）访问你的 Relay 地址，粘贴 `RELAY_TOKEN`（或访问 `https://你的relay域名/#token=你的RELAY_TOKEN` 一键免密填入），即可遥控全部机器。
