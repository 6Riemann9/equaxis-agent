# Support

Where to get help with Equaxis (`v1.5.0`).

## Documentation first

- [README.md](README.md) ([中文版](README.zh-CN.md)) — quick start, CLI/TUI 2.0, Equaxis Desktop workbench, safety model
- [CHANGELOG.md](CHANGELOG.md) — release notes and version history
- Quick Start & Reference Guides (`docs/`):
  - [docs/INSTALL.md](docs/INSTALL.md) — installation, SHA-256 & SLSA `gh attestation verify`
  - [docs/QUICKSTART.md](docs/QUICKSTART.md) — 30-second CLI, Desktop & Hub onboarding
  - [docs/CLI_REFERENCE.md](docs/CLI_REFERENCE.md) & [docs/CONFIG_REFERENCE.md](docs/CONFIG_REFERENCE.md) — subcommands, profiles & config schema
  - [docs/DESKTOP_GUIDE.md](docs/DESKTOP_GUIDE.md) — Desktop workbench, multi-window, deep links & model compare
  - [docs/TROUBLESHOOTING.md](docs/TROUBLESHOOTING.md) & [docs/UPGRADING.md](docs/UPGRADING.md) — diagnostics & config/kernel upgrades
- Architecture & Core Subsystems (`docs/`):
  - [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) — four-package microkernel, extension hooks, telemetry, Desktop/Native boundaries
  - [docs/SANDBOX.md](docs/SANDBOX.md) — 5-tier sandbox, Windows AppContainer, network proxy & SSRF defense
  - [docs/POLICY.md](docs/POLICY.md) — deterministic policy tiers, protected paths, HITL approvals
  - [docs/SWARM_AND_TODOS.md](docs/SWARM_AND_TODOS.md) & [docs/HOOKS_AND_MCP.md](docs/HOOKS_AND_MCP.md) — Swarm orchestration, Todos DAG, Hooks & MCP
  - [docs/MEMORY.md](docs/MEMORY.md) — pure-Node file memory stack and offline Dreaming
  - [docs/PROVIDER.md](docs/PROVIDER.md) — model slots, `auth.json` / `safeStorage`, custom `models.json` gateways
  - [docs/COMPANION.md](docs/COMPANION.md) — persistent AI teammates, backends, webhook & mobile dashboard
  - [docs/SELF_HOSTED_HUB.md](docs/SELF_HOSTED_HUB.md) — Detached Hub Daemon, `Detach / Reattach`, Docker & systemd deployment
  - [docs/EXTENSION_COMPATIBILITY.md](docs/EXTENSION_COMPATIBILITY.md), [docs/EXTENSION_DEV_GUIDE.md](docs/EXTENSION_DEV_GUIDE.md) & [docs/EXTENSION_PACKAGING.md](docs/EXTENSION_PACKAGING.md)
  - [docs/RELEASE_ENGINEERING.md](docs/RELEASE_ENGINEERING.md) — release pipeline, signing, auto-updater, SBOM & SLSA provenance
  - [docs/WINDOWS_REGRESSION_MATRIX.md](docs/WINDOWS_REGRESSION_MATRIX.md) — Windows verification matrix

## Getting help

- **Bugs and feature requests**: open a GitHub issue with the
  [bug report](.github/ISSUE_TEMPLATE/bug_report.yml) or
  [feature request](.github/ISSUE_TEMPLATE/feature_request.yml) form.
- **Security vulnerabilities**: see [SECURITY.md](SECURITY.md) — do not open a public issue.
- **Contributions**: see [CONTRIBUTING.md](CONTRIBUTING.md).

## Scope of support

This project is actively evolved on `main` and triaged by severity and reproducibility.
Before opening an issue, run `npm run doctor` (or `equaxis doctor`) and include its
output (redacting any sensitive tokens or local paths) along with your surface (`CLI`,
`TUI`, `Equaxis Desktop`, `Companion`, or `Hub Daemon`); it answers most environment
questions immediately.
