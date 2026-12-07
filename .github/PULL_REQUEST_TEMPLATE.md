## What & why

<!-- What does this PR change, and why? Link the issue it closes (if any). -->

Closes #

## Changes

<!-- Bullet list of the actual changes; reference files/functions when useful. -->

-

## Verification

<!-- Check what you actually ran. CI runs the core + native + desktop suites on Ubuntu and Windows. -->

- [ ] `npm run check` passes (types, arch deps, spawn hygiene, Pi versions, error visibility, file size, command collisions, docs drift)
- [ ] `npm run verify` passes (`npm run check && npm test`)
- [ ] `npm run test:protocols` passes
- [ ] `npm run desktop:test` passes (Rust `cargo test` + Desktop `typecheck` + Desktop tests, if touching `desktop/`, `crates/`, or shared `#protocol`)
- [ ] `npm run smoke:desktop` passes (if touching Desktop bridge or `equaxis-native`)
- [ ] `npm run docs:gen` re-run if modifying CLI subcommands, runtime profiles, or config schema defaults
- [ ] `npm run doctor` stays READY
- [ ] PR title follows [Conventional Commits](https://www.conventionalcommits.org/) (`feat:`, `fix:`, `docs:`, ...)

## Notes

<!-- Anything reviewers should know: design tradeoffs, follow-up work, behavior changes. -->
