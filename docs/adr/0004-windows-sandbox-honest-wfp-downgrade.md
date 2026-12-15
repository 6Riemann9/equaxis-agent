---
status: accepted
---
# 0004. Windows 沙箱网络隔离坚持诚实探测，仅无网模式声明内核强制

在 Windows 上，`crates/equaxis-native` 在 `network === "none"` 时通过纯 Win32 FFI 创建零网络能力 AppContainer SID，实现真实内核断网（`networkIsolationMode: "kernel-none"`、`networkEnforcedByKernel: true`）；而在 `allowlist` / `loopback` 模式下，我们决定显式保持 `wfp_rules_active = false`，回退至本地过滤代理（`proxy-env`）并如实上报 `networkEnforcedByKernel: false`。

在桌面端无管理员特权安装内核态 WFP 过滤规则成本高、极易与宿主机防火墙/杀毒软件或本地代理 TUN 冲突，而虚报「内核级白名单」属于严重安全欺骗。保持探针诚实让用户和策略引擎清晰区分真实内核断网（Windows `none` / Linux `bwrap --unshare-net` + UDS 网桥）与应用层代理过滤，需要绝对断网时直接切 `none` 或无特权容器。
