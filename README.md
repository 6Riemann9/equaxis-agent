<div align="center">

<img src="assets/equaxis-pink-terminal-logo.svg" alt="Equaxis" width="420" />

# EQUAXIS · 衡枢

**被治理的 Agent 运行时 · The governed agent runtime**

> 🇨🇳 **衡枢 Equaxis** — 不重写 Pi:通过 Extension API 在 Pi 内核之上,加确定性护栏、受治理的记忆、代码知识图谱与诚实的评估闭环。
>
> 🇬🇧 **Equaxis** — doesn't rewrite [Pi](https://pi.dev/). It rides on `@earendil-works/pi-coding-agent` via the extension API, adding deterministic guardrails, governed memory, a code knowledge graph, and an honest evaluation loop.

![Node](https://img.shields.io/badge/node-%3E%3D22.19-339933?logo=node.js&logoColor=white)
![Python](https://img.shields.io/badge/python-%3E%3D3.10-3776AB?logo=python&logoColor=white)
![Pi](https://img.shields.io/badge/pi-1.3.0-111111)
![CI](https://img.shields.io/github/actions/workflow/status/6Riemann9/equaxis-agent/verify.yml?branch=main&label=CI)
![License](https://img.shields.io/badge/license-MIT-blue)

</div>

```text
┌──────────────────────────────────────────────────────────────┐
│                       Pi Kernel 1.3.0                        │
│               models · sessions · TUI · tools                │
└──────────────────────────────┬───────────────────────────────┘
                               │  extension events
┌──────────────────────────────▼───────────────────────────────┐
│        Equaxis Harness (profiles: raw / minimal / std / full)│
│      policy · approval · trace · unified tool contract       │
└───┬────────┬──────────┬──────────┬────────┬────────┬─────────┘
    ▼        ▼          ▼          ▼        ▼        ▼
 Memory  Companion  CodeGraph  Subagents   Eval   Pi-Web
 SQLite  teammates   symbols     DAG     holdout  Memory Atlas
  + KG   (M0–M20+)   / calls   no-replay  gates   + KG + audit
```

## What you get

| Domain | Capabilities |
|---|---|
| 🛡️ **Governance** | Deterministic risk tiers (`low`/`medium`/`high`/`blocked`), protected paths, HITL approvals, L1 audit trail, cost brake |
| 🧩 **Runtime Profiles** | 4 startup profiles (`raw`, `minimal`, `standard`, `full`), lazy extension lifecycle, unified `ToolDescriptor`/`ToolInvocation`/`ToolOutcome` contract |
| 🤝 **Companion (M0–M20+)** | Persistent AI teammates (`workspaces/<name>`, isolated `HOME`), `DELEGATE`/`MESSAGE`/`HIRE` collaboration, `directory`/`bwrap`/`container`/`microvm` backends, diff/patch/revert, scoped credentials, budget caps, SSE live stream & zero-build web app |
| 🧠 **Memory & KG** | Pure Node native backend (`node:sqlite` + ONNX embeddings) or optional Python/Chroma bridge; `wing`/`room`/`hall` structure, Dream consolidation, Pi-Web entity drill-down, shortest-path tracing & audit rollback |
| 🗺️ **CodeGraph** | Symbol / import / call index from the TS compiler — callers, callees, change-impact, dead code, edit overlay |
| 🤖 **Subagents** | DAG scheduling, per-model concurrency, machine-checkable evidence, no-replay retry policy |
| 🎯 **Eval** | Holdout acceptance gates, capability × version delta matrix, offline trace-derived provenance |
| 📚 **Skills** | SKILL.md lifecycle, negative-space routing, verified GitHub remote install, refine ledger with rollback |
| 🎯 **Long tasks** | Durable goal state, token quotas, gates, leases, handoffs, scheduled auto-wake |
| 📡 **Observability** | JSONL traces, provider prefix-cache stability, live dashboards in pi-web |

## Quick Start

Install the CLI from npm (ships the runtime, memory core, and the bundled pi-web dashboards):

```powershell
npm install -g equaxis-agent
$env:OPENAI_API_KEY = "<your-key>"   # or configure a provider key (see docs/PROVIDER.md)
equaxis --approve                    # first run only
```

Run it from any project directory — Equaxis auto-detects `./.pi/equaxis.json` (walking up from the working directory) and falls back to the bundled template config. Open the dashboards inside the agent with `/pi-web`.

**From source** (for contributors or pi-web customization):

```powershell
git clone https://github.com/6Riemann9/equaxis-agent.git
cd equaxis-agent
npm run setup          # toolchain check + install + doctor
npm run equaxis -- --approve
```

`npm run verify:full` = TypeScript check + Node tests + protocol + memory + evaluation suites (CI also verifies `pi-web` type-check/tests and `scripts/equaxis.mjs` `100755` executable mode across `ubuntu-latest` and `windows-latest`).

## Runtime Profiles

Configured via `runtime.profile` in `.pi/equaxis.json` (`src/runtime-profiles.mjs`):

| Profile | Loaded scope | Typical use |
|---|---|---|
| `raw` | No Equaxis extensions (`pi:raw`) | Baseline Pi isolation & compatibility check |
| `minimal` | Governance core (`reliability`, `provider`, `harness-panel`, `dashboard-command`) | Everyday coding with zero Python/network startup overhead |
| `standard` | `minimal` + local engineering tools (`protocol-tools`, `ast-tools`, `tool-catalog`, `tool-scheduler`) | Default coding profile with lazy tool initialization |
| `full` | All manifest-enabled extensions (`memory`, `skills`, `subagent-engine`, `companion`, `web-crawler`, `code-graph`, `doc-wiki`, `goal-state`, `refine`, etc.) | Full feature set, multi-agent orchestration, and evaluation |

## Mission Control

| Command / Tool | What it does |
|---|---|
| `/equaxis` · `/equaxis-mode enforce\|audit\|off` | Governance state, switch policy mode |
| `/companion` · `npm run companion` | Manage persistent teammates, queue tasks, inspect diffs/patches/reverts, topology, budgets, approvals, credentials, and `serve` |
| `/memory` · `recall` · `memory_graph_search` | Memory status, semantic recall, graph retrieval |
| `/equaxis-code-graph` · `code_graph_query` | Code index status, callers/impact/dead-code queries |
| `/equaxis-goal status\|wake\|schedule` | Durable goal, quota probe, scheduled auto-wake |
| `/equaxis-wiki search\|graph\|ingest` | Doc index, wikilink graph, rebuild |
| `/equaxis-refine list\|record\|rollback` | Self-improvement ledger with undo |
| `/skills` · `skill_install` | Local + verified GitHub remote skills |
| `/equaxis-checkpoint restore <id>` | Rewind tool writes |

## Safety

- **Deterministic policy over model judgment**: high-risk calls are blocked or routed to human approval (`enforce` mode fails closed without interactive UI).
- **Command & path guardrails**: restricted read-only shell allowlist rejects `$()`/backtick command substitution, `&`/`&&`/`||`/`;`/`|` chaining, and file redirects; `policy.mjs` defends against PowerShell `-EncodedCommand`/`iex`/`Start-Process`, CMD chained writes, and cross-platform path tricks (Windows backslashes, case variations, `.`/`..` traversal, NTFS ADS, drive-relative paths).
- **Network & supply-chain checks**: `web-crawler.mjs` blocks private/reserved CIDRs, IPv4-mapped IPv6 (`::ffff:*`), octal/hex/integer IPv4 literals, cloud metadata endpoints (`169.254.169.254`, `fd00:ec2::254`, `100.100.100.200`, `metadata.google.internal`), and enforces per-hop DNS rebinding re-checks; `skill-install.mjs` blocks `-`-prefixed option injection, traversal/`%2e%2e`, non-HTTPS/non-`raw.githubusercontent.com` sources, HTTP redirects, and out-of-root `skillsDir` writes.
- **Process & credential hygiene**: `process-cleanup.mjs` bounds PID/signal inputs and timeouts (`taskkill /T /F` on Windows, `-pid` process group on POSIX); secrets never enter memory or traces, and write/edit file bodies never enter the trace stream.
- **Trust boundary**: Equaxis is an application-layer engineering harness around Pi, **not** an OS-level sandbox (use Companion `bwrap` or `container` backends when OS isolation is required). See [Security Audit](docs/SECURITY_AUDIT_REPORT.md).

## Docs

[Architecture](docs/ARCHITECTURE.md) · [Architecture Reduction](docs/ARCHITECTURE_REDUCTION_DIRECTIVE.md) · [Companion](docs/COMPANION.md) · [Policy](docs/POLICY.md) · [Memory](docs/MEMORY.md) · [Security Audit](docs/SECURITY_AUDIT_REPORT.md) · [Evaluation](docs/EVALUATION_ARCHITECTURE.md) · [Extension Interop](docs/EXTENSION_PACKAGING.md) · [Optimization Plan](docs/EQUAXIS_OPTIMIZATION_PLAN.md) · [中文版](README.zh-CN.md)

## Contributing

Contributions are welcome. See [CONTRIBUTING.md](CONTRIBUTING.md) for the development loop
(the three verification suites), commit conventions, and the pull-request process.

- 🐛 Bugs & feature ideas → [issues](https://github.com/6Riemann9/equaxis-agent/issues) (templates provided)
- 🔒 Security issues → [SECURITY.md](SECURITY.md) (never a public issue)
- 🆘 Help → [SUPPORT.md](SUPPORT.md)

## License

MIT
