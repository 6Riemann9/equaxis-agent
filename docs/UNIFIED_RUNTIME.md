# Unified Equaxis Runtime

Equaxis has three explicit repository contracts plus four internal microkernel packages:

1. `.pi/extensions/contracts.json` — Extension Manifest (order, capabilities, `promptImpact`, `failureMode`).
2. `.pi/equaxis.json` & `.pi/equaxis.schema.json` — Unified Config and JSON Schema.
3. `src/extension-runtime-services.mjs` — Shared Workspace Runtime Services (config, paths, `TelemetryHub`, diagnostics, status).
4. `packages/{protocol,sandbox,memory,observability}` — Clean acyclic microkernel (`#protocol`, `#sandbox`, `#memory`, `#observability`).

## Extension Manifest

The manifest declares:

- Pi compatibility ranges (`piRange`) and manifest versions.
- Unified config path and schema version.
- Runtime services provided per extension (`config`, `diagnostics`, `trace`, `status`).
- Extension load order, dependencies (`requires`), capabilities (`provides`), `promptImpact`, and `failureMode` (`fatal` vs `degrade`).

Extensions are loaded in manifest order when launched through `scripts/equaxis.mjs` (`--no-extensions` + explicit `-e` list): static prompt injectors (`reliability`, `skills`) stay ahead of dynamic injectors (`memory`, `intent-gate`), and `prefix-stability` runs afterward to measure the complete prompt prefix accurately.

## Unified Config

`.pi/equaxis.json` is the authoritative project configuration file. Its top-level sections map directly to `DEFAULT_EQUAXIS_CONFIG` (`src/config/defaults.mjs`):

- `providers`: default/fallback providers and thinking budgets.
- `runtime`: `profile` (`raw` | `minimal` | `standard` | `full`), shared service toggles, and release gates.
- `extensions`: manifest path and explicit `enabled` / `disabled` overrides.
- `reliability`: policy `mode` (`enforce` | `audit` | `off`), `protectPaths`, `approval`, `limits`, `costBrake`, `commandAllowlist`, and `checkpoints`.
- `advisor`: optional pre-call/plan/result recommendation advisor config.
- `memory`: pure-Node 4-layer file memory settings (`backend: "file" | "unconfigured"`, `storage: "project-global" | "workspace"`, `rootDir`, `autoRecall`, `recallLimit`, `dream`, `governance`, `segmentation`).
- `compaction`, `skills`, `codeGraph`, `goalState`, `refine`, `wiki`, `intentGate`, `protocols`, `evaluation`, `subagents`.
- `sandbox`: 5-tier sandbox defaults (`defaultTier`, `network`, `escalation`, `windows`, `container`, `ssh`).
- `observability`: telemetry storage scope (`project-global` | `workspace`), `redactionMode` (`full` | `preview` | `disabled`), file rotation, and OTLP/HTTP export.
- `desktop`: optional Desktop checkout override (`desktop.home`).

The legacy `.pi/reliability.json` and `.pi/memory.json` files remain supported as fallbacks when `.pi/equaxis.json` is absent. Deprecated schema v0 aliases and Python-era `memory` bridge keys are handled by `migrateEquaxisConfig` and `src/config-migration.mjs`.

The machine-readable JSON Schema is [`.pi/equaxis.schema.json`](../.pi/equaxis.schema.json), and runtime validation lives in `src/config/validate.mjs`.

## Protocol Adapter Configuration

External LSP and DAP processes are configured under `protocols`. Calls still require explicit `mode: "process"`, which reliability policy classifies as `HIGH` risk (requiring approval when interactive):

```json
{
  "protocols": {
    "lsp": {
      "command": "typescript-language-server",
      "args": ["--stdio"],
      "cwd": "",
      "requestTimeoutMs": 30000,
      "allowCommandOverride": false
    },
    "dap": {
      "command": "python",
      "args": ["-m", "debugpy.adapter"],
      "cwd": "",
      "requestTimeoutMs": 30000,
      "allowCommandOverride": false
    }
  }
}
```

With `allowCommandOverride: false`, tool calls cannot substitute `command`, `args`, or `cwd`. Empty commands leave the adapter unconfigured while in-memory probes stay available.

## External Edit Approval

External edits have three explicit modes:

| Mode | Behavior |
|---|---|
| `prompt` | High-risk external writes require approval for the current call. |
| `auto` | Only paths strictly inside `externalEditRoots` are auto-approved. |
| `deny` | External writes outside the workspace are blocked. |

`auto` requires at least one root. `<workspace>` is the portable token resolving to the current project root; configured project defaults restrict `auto` to `["<workspace>"]`.

## Equaxis Desktop, Rust Native & Telemetry

Equaxis Desktop (`desktop/`) replaces legacy web fork tooling with an Electron + React + Rust native desktop application (`crates/equaxis-native`):

- **Desktop runtime (`desktop/src/main/desktop-runtime.ts` & `equaxis-services.ts`)**: exposes workspace, file, git, terminal (ConPTY), approval queue, memory, and observability snapshots over Electron IPC and an authenticated loopback HTTP/WS bridge (`127.0.0.1:30142`).
- **Telemetry read path (`#observability`)**: `openProjectTelemetryReadOnly` reads `~/.equaxis/projects/<slug>/telemetry/events.jsonl` (or `.pi/runtime/telemetry/events.jsonl` when `storage: "workspace"`). Both `EquaxisServices.harnessSnapshot` and CLI `scripts/harness-snapshot.mjs` compute metrics directly from this `#observability` stream.
- **Desktop binary & checkout resolution (`.pi/extensions/desktop.ts`)**: checks `EQUAXIS_DESKTOP_HOME`, `~/.equaxis/config.json` `desktop.home`, or repo `./desktop`, and locates the Rust native binary under `crates/equaxis-native/target/{release,debug}/`.
- **Approval flow (`src/harness/approval-flow.mjs` + `desktop/src/main/agent-bridge.ts`)**: Interactive TUI prompts via `ctx.ui.select`, while headless/non-TUI runs persist approval requests under `.pi/runtime/approvals/` and Desktop surfaces in-app approve/deny controls.

## Layered Settings

Configuration layers merge in precedence order (top wins, with safety arrays `protectPaths`, `extraCommands`, `externalEditRoots` union-merged):

| Layer | Location | Scope |
|---|---|---|
| `default` | `DEFAULT_EQUAXIS_CONFIG` (`src/config/defaults.mjs`) | Baseline defaults |
| `bundled` | Package `.pi/equaxis.json` | Installation defaults (e.g., `profile: "full"`) |
| `global` | `~/.equaxis/config.json` | User-wide across all workspaces |
| `project` | `<workspace>/.pi/equaxis.json` | Current repository / project |

`src/runtime-root.mjs` keeps the **project root** (holding `.pi/equaxis.json`) separate from the **runtime root** (holding `.pi/extensions/contracts.json`, `packages/`, `src/`, `scripts/`) so data-only workspaces still run from the installed Equaxis runtime.

`loadEquaxisConfigLayers(cwd)` returns `{ defaults, bundled, global, project, effective }`, and `scripts/config-edit.mjs` supports validated `view` / `set` / `unset`.

## Known Startup Warnings & Advisories

### `builtin:tool-search` Replacement Notice (Benign)

Pi 1.3.0 prints a notice when Equaxis's `tool-catalog.ts` registers `tool_search`, omitting Pi's built-in `tool-search` so our superset (merged deferred MCP tools + `setActiveTools` activation) takes precedence. This is expected; bare `pi --no-extensions` (`npm run pi:raw`) retains the built-in tool.

### Vendored `effect` Advisory (GHSA-38f7-945m-qr2g)

Root `package.json` declares `effect@^2.4.19` exclusively for vendored `.pi/extensions/vendor/my-pi-setup` extensions (`ask-user`, `firecrawl-search`, `workflows`, etc.). Equaxis does not use `@effect/rpc` or concurrent server-side Effect RPC fibers, so the upstream advisory is non-exploitable in our topology; upgrading requires refreshing the vendored `my-pi-setup` tree together.

## Shared Runtime Services

`createExtensionRuntimeServices()` in `src/extension-runtime-services.mjs` supplies:

- `config`: merged & validated unified configuration.
- `paths`: workspace, trace, and memory directories.
- `telemetry`: workspace-scoped `TelemetryHub` sink (`emit`, `startSpan`, `metrics`, `flush`, `dispose`).
- `diagnostics.notify()` / `status.set()`: UI notifications and status updates honoring `runtime.services.*`.
- `configure()`: reload configuration and paths on workspace switch.

Verify the codebase with:

```powershell
npm run check
npm test
npm run doctor
```
