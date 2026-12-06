# Support

Where to get help with Equaxis (`v1.5.0`).

## Documentation first

- [README.md](README.md) ([中文版](README.zh-CN.md)) — quick start, CLI/TUI 2.0, Equaxis Desktop workbench, safety model
- [CHANGELOG.md](CHANGELOG.md) — release notes and version history
- Architecture & core guides (`docs/`):
  - [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) — four-package microkernel, extension hooks, telemetry, Desktop/Native boundaries
  - [docs/SANDBOX.md](docs/SANDBOX.md) — 5-tier sandbox, Windows AppContainer, network proxy & SSRF defense
  - [docs/POLICY.md](docs/POLICY.md) — deterministic policy tiers, protected paths, HITL approvals
  - [docs/MEMORY.md](docs/MEMORY.md) — pure-Node file memory stack and offline Dreaming
  - [docs/PROVIDER.md](docs/PROVIDER.md) — model slots, `auth.json` / `safeStorage`, custom `models.json` gateways
  - [docs/COMPANION.md](docs/COMPANION.md) — persistent AI teammates, backends, webhook & mobile dashboard
  - [docs/SELF_HOSTED_HUB.md](docs/SELF_HOSTED_HUB.md) — Detached Hub Daemon, `Detach / Reattach`, Docker & systemd deployment
  - [docs/RELEASE_ENGINEERING.md](docs/RELEASE_ENGINEERING.md) — release pipeline, signing, auto-updater, SBOM & SLSA provenance
  - [docs/EXTENSION_PACKAGING.md](docs/EXTENSION_PACKAGING.md) — extension contract manifest & packaging
  - [docs/WINDOWS_REGRESSION_MATRIX.md](docs/WINDOWS_REGRESSION_MATRIX.md) — Windows verification matrix

## Getting help

- **Bugs and feature requests**: open a GitHub issue with the
  [bug report](.github/ISSUE_TEMPLATE/bug_report.md) or
  [feature request](.github/ISSUE_TEMPLATE/feature_request.md) template.
- **Security vulnerabilities**: see [SECURITY.md](SECURITY.md) — do not open a public issue.
- **Contributions**: see [CONTRIBUTING.md](CONTRIBUTING.md).

## Scope of support

This project is actively evolved on `main` and triaged by severity and reproducibility.
Before opening an issue, run `npm run doctor` (or `equaxis doctor`) and include its
output (redacting any sensitive tokens or local paths) along with your surface (`CLI`,
`TUI`, `Equaxis Desktop`, `Companion`, or `Hub Daemon`); it answers most environment
questions immediately.
