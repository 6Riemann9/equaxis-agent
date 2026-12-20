<div align="center">

<a href="#why-equaxis">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/equaxis-hero-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="assets/equaxis-hero-light.svg" />
    <img src="assets/equaxis-hero-dark.svg" alt="Equaxis v1.5.0 — The Governed Agent Runtime" width="100%" />
  </picture>
</a>

<br />

[![Version](https://img.shields.io/badge/version-1.5.0-22C55E?style=flat-square)](CHANGELOG.md)
[![Node](https://img.shields.io/badge/node-%3E%3D22.19-339933?style=flat-square&logo=node.js&logoColor=white)](package.json)
[![Pi Kernel](https://img.shields.io/badge/pi%20kernel-1.8.0-0EA5E9?style=flat-square)](package.json)
[![Electron](https://img.shields.io/badge/electron-45.6.1-47848F?style=flat-square&logo=electron&logoColor=white)](desktop/package.json)
[![Rust Native](https://img.shields.io/badge/rust-equaxis--native-F97316?style=flat-square&logo=rust&logoColor=white)](crates/equaxis-native/Cargo.toml)
[![Tests](https://img.shields.io/badge/tests-1%2C310%20(967%20core%20%2B%20343%20desktop)-10B981?style=flat-square)](#verification-gates)
[![Eval](https://img.shields.io/badge/eval%20bench-8%20suites%20%C2%B7%2040%2F40-38BDF8?style=flat-square)](#verification-gates)
[![CI](https://img.shields.io/github/actions/workflow/status/6Riemann9/equaxis-agent/verify.yml?branch=main&style=flat-square&label=CI)](https://github.com/6Riemann9/equaxis-agent/actions/workflows/verify.yml)
[![License](https://img.shields.io/badge/license-MIT-6366F1?style=flat-square)](LICENSE)

<p>
  <strong>Deterministic governance, OS-kernel isolation, and native speed layered onto Pi — without rewriting Pi.</strong><br />
  <sub>A 4-package microkernel (<code>#protocol</code>, <code>#sandbox</code>, <code>#memory</code>, <code>#observability</code>), Electron Desktop workbench, Rust native sidecar, M14 FTS5 session engine, and multi-agent Swarm built over <code>@earendil-works/pi-coding-agent</code> <code>1.8.0</code>.</sub>
</p>

<p>
  <strong>English</strong> · <a href="README.zh-CN.md">简体中文</a>
  &nbsp;&nbsp;|&nbsp;&nbsp;
  <a href="#why-equaxis">Why Equaxis</a> ·
  <a href="#architecture-panorama">Architecture</a> ·
  <a href="#quick-start">Quick Start</a> ·
  <a href="#capability-deep-dive">Deep Dive</a> ·
  <a href="#documentation-map">Docs</a> ·
  <a href="ROADMAP.md">Roadmap</a>
</p>

</div>

---

<a id="why-equaxis"></a>
## Why Equaxis

Equaxis turns a probabilistic coding agent into an **auditable, kernel-isolated, multi-surface engineering runtime**. Rather than forking upstream Pi, it attaches cleanly through the Pi Extension API, single-source TypeScript/ESM contracts, and a Rust stdio NDJSON-RPC engine (`equaxis-native`).

| Pillar | v1.5.0 Capabilities & Measured Engineering Baseline | Status |
|---|---|---|
| **M14 Session & Search Engine** | `node:sqlite` **FTS5 trigram** full-text index across 64 KB bodies (10,000-row gate `p95 < 30 ms`, measured `14.24 ms`); `worker_threads` + debounced `fs.watch` offloads 5,000 `.jsonl` scans (`p99 < 50 ms` gate, measured `11.02 ms`); gap-free `sessionsReadRange` pagination & `sessionRewind` (active-stop, `.bak`, paired `toolCall`/`toolResult`, orphan `parentId` repair). | `Verified` |
| **CLI / TUI 2.0** | Rounded dual-column welcome/editor frames, clean borderless tool cards, **6 built-in themes** (`twilight`, `obsidian`, `tokyo`, `nord`, `celadon`, `paper`) with live preview & plugin yielding, Windows Terminal title guard, and direct subcommands (`doctor`, `setup`, `diagnostics`, `model`, `hub`, `teleport`) with Levenshtein `<= 2` typo protection. | `Shipped` |
| **Desktop Workbench** | **Electron 45.6.1 + React 19 + Shiki + Rust Native** (`@equaxis/desktop`): 13-domain typed RPC, M17 multi-window & `equaxis://` deep links, `Ctrl+F` in-chat search, Image Lightbox & `gitImageDiff`, redacted HTML export & PKZIP diagnostic bundle, Multi-Model Compare & Eval Bench panel, Worktree exit wizard, and `.blockmap` + `SHA-512`/`SHA-256` downgrade-proof auto-updater. | `Shipped` |
| **5-Layer OS Sandbox** | Orthogonal `#sandbox` tiers (`host`, `worktree`, `os-sandbox`, `container`, `ssh`). On Windows with `network = "none"`, prioritizes **zero-network AppContainer** (`CreateAppContainerProfile`, `CapabilityCount = 0`, kernel-enforced socket block) with honest Restricted Token + NTFS ACL + Job Object fallback; Linux `bwrap` (`--unshare-net`); macOS `seatbelt`; DNS-pinning SSRF filter proxy. | `Kernel Enforced` |
| **Swarm, Companion & Todos** | Native **Swarm** board (`swarm`, `post_message`, `read_board`, `swarm_wait`) with `n`-pools, `tasks`, `fork`, hot model switch, worktree `diff`/`merge`, USD cost brake + unified **Task Graph** (`todo_write`, `task_update`, `task_list`, `/tasks`, `blockedBy` DAG check, `<equaxis_active_tasks>` recitation); plus **Companion** (`DELEGATE`/`MESSAGE`/`HIRE`, SSE + PWA) and **Subagents**. | `Multi-Agent` |
| **Pure-Node 4L Memory & CodeGraph** | Zero-Python Markdown memory stack (`MEMORY.md` ≤200 lines / 25 KB, `notes/`, `wiki/`, `transcripts/*.jsonl`), `memory_20250818` 6-command tool, bilingual lexical/BM25 recall, and 3-gate 4-phase offline Dreaming; paired with TS AST `CodeGraph`, deterministic `DocWiki`, and resident LSP `multi_edit`. | `Zero-Python` |
| **Deterministic Governance** | AST shell classifier (`policy.mjs` / `shell-ast.mjs`), 6 permission modes (`default`, `acceptEdits`, `plan`, `auto`, `dontAsk`, `bypass`), single-use HITL approvals, Prompt Injection guard (`13/13` detection, `0/7` false positives), 4-tier MCP tool policy matrix, and `TelemetryHub` JSONL + GenAI OTLP/HTTP export. | `Fail-Closed` |
| **Verification & Gates** | **1,310 automated tests** (`967` core [Windows run: `963 pass / 4 Linux-only skipped`] + `343` desktop) + **Eval Benchmark** (`8` suites, `40/40` checks, `score = 1`) + `npm run check` (TS dual-project, AST dependency DAG, spawn hygiene, `--strict-lockfile`, empty-`catch` & file-size ratchets). | `40/40 Eval` |

---

<a id="architecture-panorama"></a>
## Architecture Panorama

<div align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/equaxis-arch-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="assets/equaxis-arch-light.svg" />
    <img src="assets/equaxis-arch-dark.svg" alt="Equaxis v1.5.0 4-Layer Architecture" width="100%" />
  </picture>
</div>

<details>
<summary><strong>Explore Microkernel Boundaries &amp; 4 Runtime Profiles (<code>#protocol</code>, <code>#sandbox</code>, <code>#memory</code>, <code>#observability</code>)</strong></summary>

#### 4-Package Acyclic Microkernel (`package.json#imports`)

Enforced by the TypeScript AST dependency gate in `scripts/check-arch-deps.mjs`:

| Package Alias | Directory | Responsibility & Dependency Rule |
|---|---|---|
| `#protocol` | `packages/protocol/*` | **Zero internal dependencies**. Single source of truth for `sandbox-spec`, `memory-port`, `telemetry`, `permission` (6 modes & risk tiers), `secrets`, `path-safety`, `prompt-injection`, `approval-events`, `hooks-schema`, `teleport`, and `workspace-events`. Built into Desktop via esbuild static aliases (`desktop/scripts/protocol-alias.mjs`). |
| `#sandbox` | `packages/sandbox/*` | Depends **only on `#protocol/*`**. Implements 5-tier isolation (`os-backends`, `windows-sandbox`, `worktree`, `container-session`, `ssh-backend`), DNS-pinning `network-proxy`, `shadow-checkpoint`, `workspace-guard`, `process-tree`, and Windows `spawn-managed`. |
| `#memory` | `packages/memory/*` | Depends **only on `#protocol/*`**. Pure Node.js ESM 4-layer Markdown stack (`store`, `retriever`, `dreamer`, `wiki-graph`, `transcripts`, `scanner`, `secrets`, `paths`). |
| `#observability` | `packages/observability/*` | Depends **only on `#protocol/*`**. `TelemetryHub` event/span bus, rotating JSONL store, `redactWithStats`, GenAI OTLP/HTTP exporter, `DoctorRegistry`, and diagnostic bundle builder. |

#### 3 Runtime Profiles (`src/runtime-profiles.mjs` · `.equaxis/equaxis.json`)

Override per launch with `--profile <name>` or `EQUAXIS_PROFILE=<name>`:

| Profile | Loaded Extension Scope | Intended Use |
|---|---|---|
| `raw` | `0` Equaxis extensions (`npm run pi:raw`) | Baseline upstream Pi `1.8.0` isolation & regression check |
| `minimal` | Fatal governance core (`provider`, `reliability-harness`) + `harness-panel`, `dashboard-command` | Lowest startup footprint with full policy, approval, cost brake & trace enforcement |
| `full` *(default)* | All manifest-enabled extensions in `.pi/extensions/contracts.json` (`sandbox`, `equaxis-tui`, `settings-panel`, `tool-catalog`, `memory`, `skills`, `task-todos`, `code-intelligence`, `context-hygiene`, `swarm`, `web-crawler`, `browser`, `subagent-engine`, `companion`, `ast-tools`, `code-graph`, `doc-wiki`, `goal-state`, `refine`, `tool-scheduler`, `protocol-tools`, etc.) | Default production workspace with full capability and on-demand lazy tool activation (`defaultActive: false` + `tool_search`) |

</details>

---

<a id="quick-start"></a>
## 30-Second Quick Start

### 1. CLI Installation & First Run

> **Distribution Channels & Current Versions**:
>
> | Channel | Current Version | What You Get & Notes |
> |---|---|---|
> | **Source Repository (`main`)** | **`1.5.0`** | Full source tree (`package.json`, `desktop/package.json`, `crates/equaxis-native/Cargo.toml`) — latest CLI, Desktop, Rust Native, Swarm & PA Relay/Mobile source |
> | **Published npm (`equaxis-agent`)** | **`0.3.6`** | Current published npm global CLI package (`npm install -g equaxis-agent`) prior to stable `v1.5.0` tag publish |
> | **GitHub Public Pre-release** | **`v1.0.0-rc.1`** | Current public pre-release Desktop assets on [GitHub Releases](https://github.com/6Riemann9/equaxis-agent/releases) (unsigned `-rc` build; `Equaxis-Desktop-1.5.0-*` artifacts apply once `v1.5.0` is tagged) |

Requires **Node.js >= 22.19.0** (`package.json#engines`). To run the current `1.5.0` workspace directly, follow **§2 From Source** below.

```powershell
# Install globally from npm (currently published package: 0.3.6)
npm install -g equaxis-agent

# Configure a provider credential (or run `/login` inside TUI — shared via ~/.equaxis/agent/auth.json)
$env:OPENAI_API_KEY = "<your-key>"      # See docs/PROVIDER.md for DeepSeek, Anthropic, Google, models.json

# Launch governed interactive runtime
equaxis --approve   # approve high-risk actions for this run
```

> [!TIP]
> **Credential & Agent Directory Alignment (v1.5.0)**: CLI and Equaxis Desktop share the same agent home — `$EQUAXIS_AGENT_DIR` / `$PI_CODING_AGENT_DIR` when set, otherwise `~/.equaxis/agent/` (`auth.json`, `models.json`, `settings.json`, auto-migrating legacy `~/.pi/agent/`), with optional per-project overrides in `.equaxis/auth.json` (legacy `.pi/auth.json` fallback).

### 2. From Source + Desktop Workbench + Self-Hosted Hub

<details open>
<summary><strong>Source Setup, Desktop Build &amp; Verification Commands</strong></summary>

```powershell
git clone https://github.com/6Riemann9/equaxis-agent.git
cd equaxis-agent

npm run setup                          # Toolchain check + root/desktop deps + config + doctor
npm run equaxis -- --approve           # approve high-risk actions for this run

# Local diagnostics & subcommands (no `--` needed; typo distance <= 2 guarded)
equaxis doctor                         # Runtime, contracts, extension-trust, sandbox & provider health check
equaxis model list                     # Inspect main / dream / advisor / planner / worker model slots
equaxis ext init my-tool               # Scaffold, AST-audit (`validate`) & pack Pi/Equaxis extensions
equaxis --profile full                 # Launch with full extension suite
```

**Equaxis Desktop (`Electron 45.6.1` + `React 19` + Rust `equaxis-native`) & Installer Verification**:

```powershell
npm run desktop:build                  # Compiles crates/equaxis-native (release) + builds Electron/Vite
npm run desktop                        # Launches Equaxis Desktop workbench

# Prebuilt GitHub Release installer verification (SHA-256 + SLSA provenance, for tagged v1.5.0 releases; current public pre-release is v1.0.0-rc.1):
# sha256sum --ignore-missing -c SHA256SUMS.txt
# gh attestation verify ./Equaxis-Desktop-1.5.0-win-x64-setup.exe --repo 6Riemann9/equaxis-agent
```

**Detached Self-Hosted Hub Daemon (`127.0.0.1:30143` local / `30142` container)**:

```bash
node scripts/hub-daemon.mjs start      # Start detached background daemon (SHA-256 timingSafeEqual auth)
node scripts/hub-daemon.mjs status --json
docker compose -f deploy/docker-compose.yml up -d --build   # Or run via hardened non-root container
```

</details>

### 3. Essential Slash Commands & Subcommands

| Surface | Command / Tool | Purpose |
|---|---|---|
| **Governance** | `/equaxis` · `/equaxis-mode enforce\|audit\|off` · `/mode` | Inspect governance status; switch policy mode or 6 permission tiers |
| **TUI 2.0** | `/theme` · `/tui` · `/help` · `/cmd` | Live-preview 6 themes (`twilight`..`paper`), toggle rounded cards, command index |
| **Swarm & Tasks** | `/swarm` · `/tasks` · `swarm` · `todo_write` | Coordinate Swarm workers, board messages, worktree diffs/merges & active Todos |
| **Sandbox** | `/sandbox` · `bash` / `powershell` | Probe OS isolation tier (`AppContainer` / `bwrap` / `seatbelt`), allow-list hosts |
| **Memory & Wiki** | `/memory` · `/memory-search` · `/memory-dream` · `/equaxis-wiki` | Manage 4-layer Markdown memory, run bilingual search & 4-phase Dreaming |
| **Code & Checkpoint** | `/equaxis-code-graph` · `multi_edit` · `lsp_query` · `/equaxis-checkpoint` | AST callers/impact queries, atomic LSP-checked edits, Shadow Git / snapshot rewind |
| **Companion & Goal** | `/companion` · `/equaxis-goal` · `/equaxis-refine` · `/skills` · `/desktop` | Persistent AI teammates, durable goal quotas, refine ledger, skills & Desktop status |

---

<a id="capability-deep-dive"></a>
## Capability Deep Dive

<details>
<summary><strong>1. Equaxis Desktop &amp; Rust Native Engine (<code>desktop/</code> + <code>crates/equaxis-native/</code>)</strong></summary>

- **13-Domain Single-Source Typed RPC** (`desktop/src/shared/rpc/registry.ts`): Compile-time 1:1 verified contract spanning `system`, `fs`, `git`, `pty`, `session`, `governance`, `preview`, `settings`, `models`, `projects`, `browser`, `tasks`, and `swarm` — synchronizing Electron IPC, Preload, HTTP/WebSocket Bridge, and `DesktopRuntime`.
- **Rust `equaxis-native` v1.5.0 Sidecar**: Speaks NDJSON-RPC over stdio (`--stdio`) for high-throughput directory indexing (`fs_engine.rs`), concurrency-serialized Git status/diff/worktree operations (`git_engine.rs`), multi-terminal ConPTY (`pty_engine.rs`), Shadow Git atomic repository snapshots (`checkpoint_engine.rs`), path guardrails (`path_guard.rs`), and Win32 AppContainer / Restricted Token execution (`windows_sandbox.rs`).
- **Workbench Productivity & M17 Capabilities**: Chat / Cowork / Code modes, M17 multi-window (`windowList`, sidebar "Open in new window", Swarm window) & `equaxis://` deep links (`open`, `project`, `teleport`), `Ctrl+F` / `Cmd+F` in-chat search, Image Lightbox & `gitImageDiff` slider diff, redacted `html`/`md`/`json` session export (`/export`) & pure-Node PKZIP diagnostic bundle (`diagnosticsExportBundle`), Multi-Model Compare (`modelsCompare` TTFT/cost/Jaccard diff) & Eval Bench (`evalBenchSnapshot`), Shiki viewer, `>400`-line collapsed diffs, `WorktreeExitModal`, and `.blockmap` + `SHA-512`/`SHA-256` downgrade-proof auto-updater.

</details>

<details>
<summary><strong>2. Multi-Agent Swarm, Companion (M0–M20+) &amp; Isolated Subagents</strong></summary>

- **Equaxis Swarm (`.pi/extensions/swarm.ts` + `src/swarm/`)**: Coordinator-driven message board (`swarm`, `post_message`, `read_board`, `swarm_wait`) supporting single workers, homogeneous `n`-copy pools (`1..8`), sliced `tasks`, conversation history `fork` (`coordinator` or member), in-place hot model switching (`swarmSwitchModel`), isolated `git worktree` execution with conflict-prechecked `diff`/`merge` (`merge` / `rebase` / `squash`), and USD budget brakes. Desktop renders a live hive topology (`SwarmOverviewPane`, `SwarmHiveGraph`, `SwarmWorktreeDrawer`).
- **Companion (`scripts/companion.mjs` · `docs/COMPANION.md`)**: Long-lived AI teammates with isolated workspaces (`~/.equaxis/projects/<slug>-<hash>/companion/workspaces/<name>/`) and private `HOME`, `DELEGATE` (including CJK bigram auto-routing & depth cap 3), `MESSAGE`, `HIRE` (`MAX_TEAMMATES = 8`), `patch`/`revert` conflict guards (`409`), mobile approval bridge, SSE event streams, and zero-build PWA.
- **DAG Subagents (`.pi/extensions/subagent-engine.ts`)**: Isolated child-process scheduling with per-model concurrency buckets, environment scrubbing, evidence validation, and no-replay retries.

</details>

<details>
<summary><strong>3. 5-Layer Kernel Sandbox, Windows AppContainer &amp; Security Guardrails</strong></summary>

- **5 Orthogonal Tiers (`#protocol/sandbox-spec` · `docs/SANDBOX.md`)**: `host` → `worktree` → `os-sandbox` → `container` (rootless OCI `--read-only --cap-drop=ALL`) → `ssh` (rejects leading `-` option injection).
- **Windows Kernel Isolation (`windows_sandbox.rs`)**: In `network = "none"`, builds an ephemeral **zero-capability AppContainer** (`CreateAppContainerProfile` + `PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES`, `CapabilityCount = 0`) blocking outbound and loopback TCP at the Windows kernel layer (`networkEnforcedByKernel: true`), paired with AppContainer SID NTFS ACLs, explicit `DENY_ACCESS` ACEs on `protectedPaths`, `PrivateDesktop`, Job Object limits, and RAII cleanup on exit. Falls back honestly to `CreateRestrictedToken` when host policy restricts AppContainer.
- **Linux & macOS Native Isolation**: Linux Bubblewrap (`bwrap`, `--unshare-net`, `--ro-bind-try` on protected paths); macOS Seatbelt (`sandbox-exec`, default-deny with explicit writable roots and proxy-port tightening).
- **SSRF & Prompt Injection Defense**: `packages/sandbox/network-proxy.mjs` pins validated public IPs at socket connection per redirect hop (`resolveAndPinUrl` + `createPinnedLookup`) and blocks private/loopback/link-local/NAT64/4in6/cloud-metadata ranges; `packages/protocol/prompt-injection.mjs` strips Unicode Tag/BiDi/zero-width obfuscation on external tool outputs.

</details>

<details>
<summary><strong>4. M14 Session Engine &amp; Pure-Node 4-Layer Memory</strong></summary>

- **M14 SQLite FTS5 & Worker Pipeline (`desktop/src/main/session-index*.ts`)**:
  - Singleton `DatabaseSync` with WAL mode and `PRAGMA user_version` migration (`v0 -> v1` FTS5 `trigram` virtual table + auto-sync triggers + `<3` char substring fallback).
  - Background `worker_threads` (`session-index-worker.ts`) with recursive/fallback `fs.watch` debounce keeps the main UI thread responsive (`11.02 ms` event-loop p99 under 5,000 `.jsonl` scan).
  - Bounded `400`-message viewport with gap-free backward paging (`sessionsReadRange` + `mtimeMs/size` cache invalidation + `computeAnchoredScrollTop`) and atomic `sessionRewind` (stops live subprocess, writes `.bak`, preserves paired `toolCall`/`toolResult`, repairs orphan `parentId` chains).
- **Zero-Python File Memory (`packages/memory/` · `docs/MEMORY.md`)**:
  - Anchored to Git common root (`~/.equaxis/projects/<slug>-<hash12>/memory/`): `transcripts/*.jsonl` (Layer 1, secret-redacted) → `notes/*.md` (Layer 2, closed 4-type YAML frontmatter) → `wiki/*.md` (Layer 3, wikilink graph) → `MEMORY.md` (Layer 4, hard capped at 200 lines / 25 KB).
  - Driven via Anthropic `memory` (`memory_20250818` 6 commands), bilingual lexical/BM25 ranking, `memoryAge` staleness tags, and 3-gate 4-phase offline Dreaming (`Orient → Gather → Consolidate → Prune & Index`).

</details>

<a id="verification-gates"></a>
<details>
<summary><strong>5. Verification Matrix, Eval Benchmark &amp; Developer Commands</strong></summary>

| Command | Scope & Observed Baseline |
|---|---|
| `npm run check` | TypeScript dual-project checks (`tsconfig.json` & `tsconfig.extensions.json`), AST architecture dependency gate, Windows `spawn` hygiene gate, strict Pi `1.8.0` lockfile check, TypeScript AST empty-`catch` ratchet (`check-error-visibility.mjs`), file-size ratchet (`check-file-size.mjs`), command collision & docs-drift gate (`check-docs-drift.mjs`) |
| `npm test` | Core Node.js test runner: **967 tests** across 139 test files (Windows run: `963 pass / 0 fail / 4 Linux-only skipped`) |
| `npm run desktop:test` | Rust `cargo test` (`equaxis-native`) + Desktop `tsc --noEmit` + Desktop suite (**343 tests** across 73 test files, including M14 Wave 1–3 & 5-way worktree stress test) |
| `npm run eval:bench -- --json` | Offline benchmark across **8 suites / 40 checks** (`policy-allowlist`, `sandbox-path-safety`, `memory-stack`, `prefix-stability`, `observability-metrics`, `prompt-injection-detection`, `mcp-tool-policy-matrix`, `schedule-approval-safety`): **40/40 pass (`score = 1`)** in ~347 ms |
| `npm run test:protocols` | MCP / ACP / LSP / DAP protocol adapter verification suite |
| `npm run smoke:desktop` | End-to-end Desktop bridge + `equaxis-native` smoke check with zero descendant process leak assertions |
| `npm --prefix desktop run test:e2e` | Playwright real Electron resilience scenarios (`desktop/tests/e2e/electron-resilience-m5.spec.ts`) |
| PA Mobile / WebRTC / Relay boundaries | Android Flutter client (`mobile/`, PR #277 removed the unused WebRTC stub) uses encrypted WSS relay only, with read-only remote file tree/preview (`FilesScreen`) and unstaged/staged diff review (`DiffScreen`); `flutter test` validates `PaController`, `StreamSeqDeduplicator`, WSS reconnect handling, and UI widgets locally (live Android device + public TLS `wss://` pending manual verification); Desktop `PaRtcBridge` / `pa-rtc-host.ts` (for PA Web optional DataChannel) is tested with simulated IPC; Node protocol & security tests target `src/pa-relay/local-relay.mjs` (`ws://127.0.0.1`) and `#protocol/pa-relay-security`, whereas Cloudflare Worker `relay/src/index.ts` is verified locally by `npm --prefix relay run typecheck` only (see [PA Acceptance Report](docs/pa/PA_ACCEPTANCE_REPORT.md)) |
| `npm --prefix desktop run test:magpie` | Opt-in live Electron test through local Magpie. Build the desktop first. This sends a verification code and a short chat request in a temporary workspace. Charges may apply. |
| `npm --prefix desktop run test:magpie -- --queue` | Billable live queue check with a tool-capable model. It denies a write in a temporary project, reloads the window, resumes two reordered messages and verifies both real replies in session logs. |
| `npm --prefix desktop run test:magpie:restart` | Opt-in, billable CLI and headless desktop check. Set `EQUAXIS_LIVE_MODEL` to a second Magpie model. Restarts the bridge and browser, checks that the queue stays paused, switches models and verifies a single delivery. |
| `npm --prefix desktop run test:magpie:skills` | After building the desktop, run three billable requests through the default local Magpie model. Checks user, project and legacy skills, command name collisions, draft preservation and restored file references in a headless browser. |

Magpie uses the loopback service configured in `~/.equaxis/agent/models.json` and the default from `settings.json`. For a first-turn routing check, set `EQUAXIS_LIVE_MODEL` to another configured Magpie ID such as `auto/glm-5.3-flash`. The test compares the stored session model and token count with the selection and usage card. It runs separately from the default test suite.

</details>

---

<a id="documentation-map"></a>
## Documentation Map

| Area | Guide |
|---|---|
| **Getting Started** | [Installation & Integrity Verification](docs/INSTALL.md) · [30-Second Quick Start](docs/QUICKSTART.md) · [Desktop Workbench Guide](docs/DESKTOP_GUIDE.md) · [Upgrading & Migration](docs/UPGRADING.md) · [Troubleshooting](docs/TROUBLESHOOTING.md) |
| **CLI, Config & Architecture** | [Docs Index](docs/README.md) · [Architecture](docs/ARCHITECTURE.md) · [Domain Glossary](GLOSSARY.md) · [Dev Pitfalls & Invariants](docs/engineering/DEV_PITFALLS.md) · [Change Playbook](docs/engineering/CHANGE_PLAYBOOK.md) · [Runtime State & Env Map](docs/engineering/RUNTIME_STATE_AND_ENV.md) · [Protocols Map](docs/engineering/PROTOCOLS_MAP.md) · [Frontend Design System](docs/engineering/DESIGN_SYSTEM.md) · [CLI Reference](docs/CLI_REFERENCE.md) · [Config Reference](docs/CONFIG_REFERENCE.md) · [Provider & Model Slots](docs/PROVIDER.md) · [Hooks & MCP](docs/HOOKS_AND_MCP.md) |
| **Agents, Memory & Extensions** | [Swarm & Unified Todos](docs/SWARM_AND_TODOS.md) · [Companion Teammates](docs/COMPANION.md) · [Pure-Node 4-Layer Memory](docs/MEMORY.md) · [Extension Compatibility](docs/EXTENSION_COMPATIBILITY.md) · [Extension Dev Guide](docs/EXTENSION_DEV_GUIDE.md) · [Extension Packaging](docs/EXTENSION_PACKAGING.md) |
| **Security, Hub & Release** | [5-Layer Sandbox & AppContainer](docs/SANDBOX.md) · [Governance & Policy](docs/POLICY.md) · [Self-Hosted Hub Daemon](docs/SELF_HOSTED_HUB.md) · [Release Engineering, Signing & SBOM](docs/RELEASE_ENGINEERING.md) · [Windows Regression Matrix](docs/WINDOWS_REGRESSION_MATRIX.md) · [Security Reporting](SECURITY.md) · [Changelog](CHANGELOG.md) |
| **Community & Archive** | [Contributing](CONTRIBUTING.md) · [Support](SUPPORT.md) · [Code of Conduct](CODE_OF_CONDUCT.md) · [Historical Docs Archive](docs/history/README.md) · [中文文档](README.zh-CN.md) |

---

<div align="center">
  <sub>Licensed under the <a href="LICENSE">MIT License</a> · Built for governed, verifiable AI software engineering.</sub>
</div>
