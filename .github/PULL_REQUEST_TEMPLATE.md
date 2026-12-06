## What & why

<!-- What does this PR change, and why? Link the issue it closes (if any). -->

Closes #

## Changes

<!-- Bullet list of the actual changes; reference files/functions when useful. -->

-

## Verification

<!-- Check what you actually ran. CI runs the core + native + desktop suites on Ubuntu and Windows. -->

- [ ] `npm run check` passes (types, arch deps, spawn hygiene, Pi versions, error visibility, file size)
- [ ] `npm test` passes
- [ ] `npm run test:protocols` passes
- [ ] `npm --prefix desktop run typecheck && npm --prefix desktop test` passes (if touching `desktop/` or shared `#protocol`)
- [ ] `cargo test --manifest-path crates/equaxis-native/Cargo.toml` passes (if touching `crates/equaxis-native/`)
- [ ] `npm run doctor` stays READY
- [ ] PR title follows [Conventional Commits](https://www.conventionalcommits.org/) (`feat:`, `fix:`, `docs:`, ...)

## Notes

<!-- Anything reviewers should know: design tradeoffs, follow-up work, behavior changes. -->
