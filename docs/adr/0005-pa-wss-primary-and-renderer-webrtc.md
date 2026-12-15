---
status: accepted
---
# 0005. PA 远控以认证 WSS 中继为主通道，渲染层承载可选 WebRTC 且审批强禁直连

PA 异地远控坚持以客户端与节点分别主动出站连接中继 WSS（`/ws/client` + `/ws/node`）作为第一可用主通道；可选 WebRTC DataChannel 加速在桌面端不引入 Node 原生 C++ 绑定，而是由 Electron 渲染进程懒加载 `pa-rtc-host.ts` 经受信任 IPC 桥接 `PaRtcBridge`，打洞超过 `2.5s` 静默回退 WSS；同时在桌面端与移动端双重禁止 `resolve_approval` / `approve_action` 走 WebRTC 直连。

在 Node 主进程引入原生 WebRTC 模块会大幅拖垮三端 CI 编译与打包可靠性，且企业网/对称 NAT 下直连成功率不可控。把 WSS 作为单一权威可靠底座、用渲染层原生 `RTCPeerConnection` 做只读/流式辅助加速，并强制高危审批只走带 HMAC-SHA256 签名的 WSS 链路，可以在不牺牲打包体积与审批不可抵赖性的前提下获得局域网与低延迟加速收益。
