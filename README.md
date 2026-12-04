<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/equaxis-logo-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset="assets/equaxis-logo-light.svg" />
  <img src="assets/equaxis-logo-light.svg" alt="Equaxis" width="360" />
</picture>

# EQUAXIS · 衡枢

**被治理的 Agent 运行时 · The governed agent runtime**

> 🇨🇳 **衡枢 Equaxis** — 不重写 Pi：通过 Extension API、四包微内核与 Electron Desktop，在 Pi 内核之上提供确定性安全治理、5 层沙箱隔离、纯 Node 文件式记忆与统一可观测性。
>
> 🇬🇧 **Equaxis** — doesn't rewrite [Pi](https://pi.dev/). It layers a 4-package microkernel (`#protocol`, `#sandbox`, `#memory`, `#observability`), Electron Desktop, and a Rust native engine (`equaxis-native`) onto `@earendil-works/pi-coding-agent` via the Extension API.

![Node](https://img.shields.io/badge/node-%3E%3D22.19-339933?logo=node.js&logoColor=white)
![Pi](https://img.shields.io/badge/pi-1.3.0-111111)
![Rust](https://img.shields.io/badge/rust-equaxis--native-orange)
![CI](https://img.shields.io/github/actions/workflow/status/6Riemann9/equaxis-agent/verify.yml?branch=main&label=CI)
![License](https://img.shields.io/badge/license-MIT-blue)

</div>

```text
┌─────────────────────────────────────────────────────────────────────────┐
│             Pi Kernel 1.3.0 (CLI / RPC)   +   Equaxis Desktop           │
│         models · sessions · TUI · tools · Electron + Rust native        │
└────────────────────────────────────┬────────────────────────────────────┘
                                     │  extension events / RPC
┌────────────────────────────────────▼────────────────────────────────────┐
│        Equaxis Orchestration (`src/` + `.pi/extensions/`, 4 profiles)   │
│     policy · approval-flow · loop/budget guards · lazy-lifecycle        │
└───┬──────────────────┬──────────────────┬──────────────────┬────────────┘
    ▼                  ▼                  ▼                  ▼
#protocol          #sandbox           #memory         #observability
contracts       5-tier isolation   4-layer Markdown   TelemetryHub + OTLP
permission      network proxy      memory_20250818    redactWithStats
secrets/paths   Rust Win32/POSIX   Dreaming + Wiki    Doctor + Prefix
```

## What you get

| Domain | Capabilities |
|---|---|
| 🛡️ **Governance & Policy** | Deterministic risk tiers (`low`/`medium`/`high`/`blocked`), `protectPaths`, 6 permission modes (`default`/`acceptEdits`/`plan`/`auto`/`dontAsk`/`bypass`), HITL approvals, checkpoint/rollback, cost brake |
| 📦 **Microkernel Packages** | Strictly acyclic dependency boundary (`#protocol` zero internal deps; `#sandbox`, `#memory`, `#observability` only depend on `#protocol/*`, gated by `scripts/check-arch-deps.mjs`) |
| 🧱 **5-Tier Sandbox & Native** | `host` / `worktree` / `os-sandbox` (Linux `bwrap`, macOS `seatbelt`, Windows Restricted Token via `crates/equaxis-native`) / `container` / `ssh`, plus SSRF-hardened DNS-pinning HTTP/CONNECT proxy |
| 🖥️ **Equaxis Desktop** | Electron + React workspace (`desktop/`) + Rust native sidecar (`crates/equaxis-native`) for file/Git/ConPTY/Win32 sandbox acceleration, launched via `npm run desktop` or `/desktop` |
| 🧩 **Runtime Profiles** | 4 startup profiles (`raw`, `minimal`, `standard`, `full`) and lazy extension loading (`src/lazy-lifecycle.mjs`) |
| 🤝 **Companion (M0–M20+)** | Persistent AI teammates (`workspaces/<name>`), `DELEGATE`/`MESSAGE`/`HIRE` collaboration, `directory`/`bwrap`/`container`/`ssh` backends, diff/patch/revert, approvals, budgets, SSE stream & PWA |
| 🧠 **Pure-Node File Memory** | Zero-Python 4-layer Markdown memory (`MEMORY.md`, `notes/`, `wiki/`, `transcripts/`), `memory_20250818` 6 commands, bilingual lexical recall, Wiki graph & offline Dreaming (`~/.equaxis/projects/<slug>/memory/`) |
| 🗺️ **CodeGraph & DocWiki** | TypeScript AST symbol/import/call index + deterministic Markdown doc index & wikilink graph |
| 🤖 **Subagents** | Isolated child-process DAG scheduling, per-model concurrency buckets, evidence checks, no-replay retries |
| 📚 **Skills & Long Tasks** | `SKILL.md` lifecycle with guarded candidate review, verified GitHub remote install, durable `goal-state` quotas & auto-wake |
| 📡 **Observability** | `TelemetryHub` project-global JSONL (`events.jsonl` with size rotation), `redactWithStats`, GenAI OTLP/HTTP trace export, KV prefix-stability tracking |

## Quick Start

Install from npm:

```powershell
npm install -g equaxis-agent
$env:OPENAI_API_KEY = "<your-key>"   # or configure a provider key (see docs/PROVIDER.md)
equaxis --approve                    # first run only
```

Run from any project directory — Equaxis walks up to detect `./.pi/equaxis.json` (plus `~/.equaxis/config.json`) and falls back to the bundled template config.

**From source**:

```powershell
git clone https://github.com/6Riemann9/equaxis-agent.git
cd equaxis-agent
npm run setup          # toolchain check + npm install + config + doctor
npm run equaxis -- --approve
```

**Desktop & Rust native engine**:

```powershell
npm run desktop:build  # cargo build --release (equaxis-native) + Electron/Vite build
npm run desktop        # launch Equaxis Desktop
```

Run verification suites:

```powershell
npm run check          # TypeScript checks + AST architecture dependency gate
npm test               # Node.js test suite
npm run desktop:test   # Rust cargo test + Desktop typecheck + Desktop tests
```

## Runtime Profiles

Configured via `runtime.profile` in `.pi/equaxis.json` (`src/runtime-profiles.mjs`):

| Profile | Loaded scope | Typical use |
|---|---|---|
| `raw` | No Equaxis extensions (`pi:raw`) | Baseline Pi isolation & compatibility check |
| `minimal` | Governance core (`provider`, `reliability`, `harness-panel`, `dashboard-command`) | Everyday coding with minimal startup overhead |
| `standard` | `minimal` + local engineering tools (`protocol-tools`, `ast-tools`, `tool-catalog`, `tool-scheduler`) | Default coding profile with lazy tool initialization |
| `full` | All manifest-enabled extensions (`sandbox`, `skills`, `memory`, `subagent-engine`, `companion`, `web-crawler`, `code-graph`, `doc-wiki`, `goal-state`, `refine`, `desktop-command`, `prefix-stability`, `intent-gate`, `settings-panel`) | Full feature set, multi-agent orchestration, and desktop integration |

## Mission Control

| Command / Tool | What it does |
|---|---|
| `/equaxis` · `/equaxis-mode enforce\|audit\|off` | Governance state, switch policy mode |
| `/desktop` · `npm run desktop` | Inspect or launch Equaxis Desktop + Rust native status |
| `/sandbox` · `bash` / `powershell` | Inspect sandbox tier/network policy and run isolated shell commands |
| `/companion` · `npm run companion` | Manage persistent teammates, queue tasks, inspect diffs/patches/reverts, approvals, credentials |
| `/memory` · `/memory-search` · `/memory-dream` · `memory` | File-based memory status, search, dreaming, and `memory_20250818` ops |
| `/equaxis-code-graph` · `code_graph_query` | Code index status, callers/impact/dead-code queries |
| `/equaxis-goal status\|wake\|schedule` | Durable goal, quota probe, scheduled auto-wake |
| `/equaxis-wiki search\|graph\|ingest` | Doc index, wikilink graph, rebuild |
| `/equaxis-refine list\|record\|rollback` | Self-improvement ledger with undo |
| `/skills` · `skill_install` | Local + verified GitHub remote skills |
| `/equaxis-checkpoint restore <id>` | Rewind tool writes |

## Safety

- **Shared security primitives (`#protocol`)**: secret detection/redaction rules (`secrets.mjs`), cross-platform path jail with dangling-symlink traversal checks (`path-safety.mjs`), and 6-tier permission mode semantics (`permission.mjs`) share a single protocol authority.
- **Command & path guardrails**: restricted read-only shell allowlist rejects command substitution, unapproved chaining, and protected-path redirects; `policy.mjs` and `sandbox` defend against PowerShell/CMD tricks, traversal, NTFS ADS (`:stream`), trailing dots/spaces, and Windows reserved device names.
- **5-tier sandbox & network egress proxy**: `network-proxy.mjs` enforces domain allowlists, SSRF private/metadata IP checks with DNS pinning, while platform backends enforce `bwrap` / `seatbelt` / Windows Restricted Token / `container` isolation.
- **Process & credential hygiene**: `process-tree.mjs` bounds PID/signal cleanup (`taskkill /T /F` on Windows, `-pid` process group on POSIX); credentials never persist unredacted into memory transcripts or telemetry events.

## Docs

[Architecture](docs/ARCHITECTURE.md) · [Unified Runtime](docs/UNIFIED_RUNTIME.md) · [File Architecture](docs/FILE_ARCHITECTURE.md) · [Sandbox](docs/SANDBOX.md) · [Companion](docs/COMPANION.md) · [Policy](docs/POLICY.md) · [Memory](docs/MEMORY.md) · [Architecture Reduction](docs/ARCHITECTURE_REDUCTION_DIRECTIVE.md) · [Extension Interop](docs/EXTENSION_PACKAGING.md) · [Provider Setup](docs/PROVIDER.md) · [中文版](README.zh-CN.md)

## Contributing

Contributions are welcome. See [CONTRIBUTING.md](CONTRIBUTING.md) for development checks, commit conventions, and pull-request workflow.

- 🐛 Bugs & feature ideas → [issues](https://github.com/6Riemann9/equaxis-agent/issues)
- 🔒 Security issues → [SECURITY.md](SECURITY.md) (never open a public issue)
- 🆘 Help → [SUPPORT.md](SUPPORT.md)

## License

MIT
