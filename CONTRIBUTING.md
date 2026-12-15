# Contributing to Equaxis

Thanks for considering a contribution. Equaxis is a governed, observable, and
isolated agent runtime built on top of [Pi](https://pi.dev/) (`@earendil-works/pi-coding-agent` `1.8.0`) —
the microkernel packages, policy guardrails, kernel sandboxing, desktop workbench,
and evaluation suites are the product. Keep the guardrails honest: changes must
never weaken the deterministic policy layer, sandbox confinement, audit trail,
or no-replay subagent boundaries.

## Prerequisites & Getting started

- **Required**: Node.js `>=22.19.0`, npm
- **Optional**: Rust / Cargo (only needed when compiling `crates/equaxis-native` from source or running `cargo test`)
- **Optional**: Python 3.12 + `debugpy` (only needed when running live DAP probe tests via `npm run test:protocols:live`)

```bash
git clone https://github.com/6Riemann9/equaxis-agent.git
cd equaxis-agent
npm install
npm run setup          # checks Node, installs root & Desktop deps, runs doctor
```

## Architecture & Project layout

See [docs/README.md](docs/README.md) for the full documentation index, [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for the full design and dependency DAG, [GLOSSARY.md](GLOSSARY.md) for canonical domain terminology, [docs/engineering/DEV_PITFALLS.md](docs/engineering/DEV_PITFALLS.md) for historical development pitfalls and non-negotiable invariants, [docs/engineering/CHANGE_PLAYBOOK.md](docs/engineering/CHANGE_PLAYBOOK.md) for multi-file wiring checklists, [docs/engineering/RUNTIME_STATE_AND_ENV.md](docs/engineering/RUNTIME_STATE_AND_ENV.md) & [docs/engineering/PROTOCOLS_MAP.md](docs/engineering/PROTOCOLS_MAP.md) for state/env/protocol boundaries, [docs/engineering/DESIGN_SYSTEM.md](docs/engineering/DESIGN_SYSTEM.md) for the cross-platform frontend design language, and `docs/adr/` for key architectural decisions.

| Path | What lives there |
|---|---|
| `packages/protocol/` (`#protocol`) | Zero-dep shared contracts (`sandbox-spec`, `memory-port`, `telemetry`, `permission`, `secrets`, `path-safety`, `prompt-injection`, `teleport`, `hooks-schema`, `approval-events`, `workspace-events`) |
| `packages/sandbox/` (`#sandbox`) | 5-tier isolation backends (`host` / `worktree` / `os-sandbox` / `container` / `ssh`), DNS-pinning proxy, checkpoint/workspace guards, managed spawn & process-tree cleanup |
| `packages/memory/` (`#memory`) | Pure-Node file memory stack (`MEMORY.md`, `notes/`, `wiki/`, `transcripts/`, offline Dreaming) |
| `packages/observability/` (`#observability`) | `TelemetryHub`, rotating `events.jsonl`, OTLP HTTP exporter, redaction, `DoctorRegistry` |
| `src/` | Runtime orchestration (policy, config, CLI subcommands, Companion, Hub Daemon, Swarm, ACP, TUI) — plain Node ESM (`.mjs`) |
| `.pi/extensions/` | Pi `1.8.0` extensions in TypeScript (`.ts`), registered in `.pi/extensions/contracts.json` |
| `desktop/` | Equaxis Desktop workbench (Electron `45.6.1`, Vite 6, React 19, TypeScript) & Playwright E2E |
| `crates/equaxis-native/` | Rust native engine (`equaxis-native`) over stdio NDJSON-RPC (index, Git, PTY, path guard, Windows AppContainer / Restricted Token sandbox) |
| `scripts/` | CLI entry (`scripts/equaxis.mjs`), setup, doctor, SBOM, version bump, benchmarks |
| `tests/` & `desktop/tests/` | Node test suites (`tests/*.test.mjs`, `desktop/tests/*.test.mjs`) and Playwright Electron E2E |
| `docs/` | [Docs Index](docs/README.md), [Install](docs/INSTALL.md), [Quickstart](docs/QUICKSTART.md), [CLI Reference](docs/CLI_REFERENCE.md), [Config Reference](docs/CONFIG_REFERENCE.md), [Architecture](docs/ARCHITECTURE.md), [Sandbox](docs/SANDBOX.md), [Policy](docs/POLICY.md), [Desktop Guide](docs/DESKTOP_GUIDE.md), [Swarm & Todos](docs/SWARM_AND_TODOS.md), [Hooks & MCP](docs/HOOKS_AND_MCP.md), [Extension Dev & Compatibility](docs/EXTENSION_COMPATIBILITY.md), [Release Engineering](docs/RELEASE_ENGINEERING.md), [Windows Matrix](docs/WINDOWS_REGRESSION_MATRIX.md) |

## Verification loop

Run the verification gates before pushing:

```bash
# 1. Static checks (types, arch DAG, spawn hygiene, Pi lockfile alignment, error visibility, file size, docs drift)
npm run check

# 2. Core check + Node test suite combined
npm run verify

# 3. Protocol & governance gates + offline evaluation benchmark
npm run test:protocols
npm run eval:bench -- --json

# 4. Rust native tests + Desktop typecheck & tests
npm run desktop:test

# 5. End-to-end Desktop bridge + equaxis-native smoke test
npm run smoke:desktop

# 6. Regenerate CLI / Config docs when changing subcommands, profiles, or schema defaults
npm run docs:gen

# 7. Doctor should stay READY
npm run doctor
```

`npm run verify` runs `npm run check && npm test`; `npm run verify:full` adds `npm run test:protocols`.

Notes for contributors:

- **Microkernel boundaries**: external layers (`src/`, `.pi/extensions/`, `desktop/src/`) must import internal kernels via `#protocol`, `#sandbox`, `#memory`, `#observability` aliases from `package.json#imports` — `npm run check` (`check-arch-deps.mjs`) rejects cross-boundary relative imports.
- **Process spawn hygiene**: use `#sandbox/spawn-managed` (`spawnManaged` / `spawnSyncManaged`) so Windows `.cmd` invocations never spawn console windows or hit Node 24 `EINVAL` (`check-spawn-hygiene.mjs`).
- **Extension contracts**: new extensions **must** be registered in `.pi/extensions/contracts.json` or they never load; `.pi/settings.json` must remain clean without `defaultProvider`/`defaultModel`.
- **Config schema**: new config sections must be added across `src/config/defaults.mjs` (`DEFAULT_EQUAXIS_CONFIG`), `src/config-sections.mjs`, `src/config/merge.mjs` (`mergeConfig`), `src/config/validate.mjs` (`validateEquaxisConfig`), and `.pi/equaxis.schema.json`.
- **Platform & POSIX hygiene**: keep tests cross-platform (avoid Windows-only assumptions, `path.join` with absolute inputs, or same-millisecond timestamp ordering), and preserve git executable mode `100755` on `scripts/equaxis.mjs`.
- **No-replay subagents**: never automatically retry an execution attempt whose side effects may already have been applied.

## Commit conventions

This repository follows [Conventional Commits](https://www.conventionalcommits.org/):

```
<type>[optional scope]: <description>
```

- `feat:` new capability · `fix:` bug fix · `docs:` documentation · `test:` tests ·
  `refactor:` behavior-preserving restructure · `perf:` · `ci:` workflow changes · `chore:`
- Breaking changes: `feat!:` / `BREAKING CHANGE:` footer (maps to the next MAJOR)
- Keep commits small and focused; one logical change per commit, with a body that says *why*
  when the title alone cannot.
- PR titles follow the same convention — `.github/workflows/pr.yml` enforces them.

## Pull requests

1. Branch from `main`, keep the PR small and focused. For large or controversial changes,
   open an issue first to discuss before building.
2. Use a **draft pull request** for work in progress — it still runs CI but does not request
   review until you mark it ready.
3. Fill in the [PR template](.github/PULL_REQUEST_TEMPLATE.md): what & why, the change list,
   and the verification you actually ran.
4. CI (`verify` + PR semantic title checks) must pass before merge.
5. Merges use squash: the PR title becomes the commit message, so make it a good
   conventional-commits title.

## Reporting issues

- Bugs: use the [bug report template](.github/ISSUE_TEMPLATE/bug_report.yml) — include the
  exact reproduction, environment, and `npm run doctor` (or redacted `equaxis diagnostics`) output.
- Feature requests: use the [feature request template](.github/ISSUE_TEMPLATE/feature_request.yml).
- Security vulnerabilities: **do not open a public issue** — see [SECURITY.md](SECURITY.md).
- Questions: see [SUPPORT.md](SUPPORT.md).
