# Security Policy

Equaxis enforces defense-in-depth across its CLI/TUI runtime, Companion workers,
Hub Daemon, and Electron Desktop workbench:

- **5-tier orthogonal sandbox** ([docs/SANDBOX.md](docs/SANDBOX.md)): `host` (env scrubbing & process-tree cleanup), `worktree` (isolated `git worktree`), `os-sandbox` (**Windows**: zero-network AppContainer kernel isolation via `crates/equaxis-native/src/windows_sandbox.rs` when `network === "none"`, with Restricted Token + Capability SID + NTFS ACL + PrivateDesktop + Job Object fallback; **Linux**: Bubblewrap `bwrap` + `--unshare-net` UDS proxy bridge; **macOS**: Seatbelt `sandbox-exec`), rootless `container` (`docker`/`podman` `--read-only --cap-drop=ALL --security-opt=no-new-privileges`), and hardened `ssh`.
- **Network filtering & anti-SSRF / prompt-injection defense**: local DNS-pinning HTTP/`CONNECT` filtering proxy (`packages/sandbox/network-proxy.mjs`) blocking private/loopback/link-local/metadata IPs across redirects, paired with `#protocol/prompt-injection` output scanning (`block` / `warn` / `audit`).
- **Deterministic policy engine & HITL approvals** ([docs/POLICY.md](docs/POLICY.md)): `src/policy.mjs` and `#protocol/permission` enforce 6 permission modes, `protectPaths` (`.env`, `.git/`, `node_modules/`, `*.pem`, `*.key`, `.pi/runtime/approvals/`), per-turn tool/high-risk call limits, Session Cost Brake, and fail-closed approval queues.
- **Workspace path guards**: `#protocol/path-safety` and `crates/equaxis-native/src/path_guard.rs` reject symlink/junction escapes, UNC/device paths, NTFS alternate data streams (`::$DATA`), and trailing dot/space spoofing.
- **Desktop hardening, encrypted credentials & supply chain** ([docs/RELEASE_ENGINEERING.md](docs/RELEASE_ENGINEERING.md)): Electron `45.6.1` origin/IPC hardening (`desktop/src/main/security-hardening.ts`), workspace trust gate (`workspace-trust-service.ts`), isolated `equaxis-sandbox://` MCP App protocol with strict CSP, Electron `safeStorage` credential vault (`credential-vault.ts` — encrypted at rest, never plaintext on disk), Ed25519/Minisign + Authenticode/codesign update verification, CycloneDX 1.5 SBOMs, and GitHub SLSA Build Provenance.
- **Secrets never committed**: `.pi/auth.json`, `.equaxis/`, `.env`, and runtime state directories are gitignored; credentials must never be committed to source, `models.json`, or `.pi/settings.json`.

## Reporting a vulnerability

**Do not open a public issue for security problems.** Report privately so the issue can be
fixed before it is disclosed.

- Report privately through GitHub **Private Vulnerability Reporting** — *Security → Report a vulnerability*
  on the repository (https://github.com/6Riemann9/equaxis-agent/security/advisories/new).
- Never attach unredacted `.env`, `~/.pi/agent/auth.json`, or `hub.token` files; when sharing logs, use `equaxis diagnostics --json` or Desktop's redacted diagnostics bundle export.

Please include:

- The affected version (`v1.5.0` or commit SHA) and environment (OS, Node.js version, surface: CLI / TUI / Desktop / Hub / Companion, config).
- A minimal reproduction — commands, config snippets (redacting any secrets), and trace lines if available.
- Impact assessment and, if you have one, a suggested fix.

## What is in scope

- **Sandbox & isolation escapes**: AppContainer / Restricted Token / `bwrap` / Seatbelt / container confinement bypasses, env scrubbing leaks, or DNS-pinning / SSRF proxy bypasses.
- **Governance & policy bypasses**: shell/AST policy classification gaps (`src/policy.mjs`, `src/shell-allowlist.mjs`, `src/shell-ast.mjs`), approval-queue tampering, workspace trust bypasses, or audit-trail forgery.
- **Path-safety escapes**: writes or reads reaching `protectPaths`, `.env`, key files, symlink/junction targets, or paths outside authorized workspace roots.
- **Secret handling & credential leaks**: plaintext credentials leaking into memory stores, telemetry/traces, checkpoints, Hub logs, or Desktop `safeStorage` bypasses.
- **Desktop & updater security**: `equaxis-sandbox://` CSP/origin escapes, IPC sender/frame validation bypasses, auto-updater rollback/SSRF/signature bypasses, and Hub/Companion CSRF or Host-header rebinding bypasses.

## What is out of scope

- Vulnerabilities inside upstream dependencies (`@earendil-works/pi-*`, `electron`, system `bwrap` / `docker` / OpenSSH) unless caused by how Equaxis configures or invokes them — report upstream bugs directly to their respective projects.
- User-initiated `!` / `!!` shell escapes in interactive mode (explicitly initiated by the human user rather than model `tool_call`, as documented in [docs/POLICY.md](docs/POLICY.md)).

## Process

1. Maintainers triage within 7 days and confirm receipt.
2. A fix is prepared, verified against `npm run verify:full` and `npm run desktop:test`, and released.
3. The advisory is published after the fix lands; disclosure timing is coordinated with the
   reporter.
