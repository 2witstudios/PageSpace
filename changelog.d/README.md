# Changelog fragments

Don't edit `## [Unreleased]` in `CHANGELOG.md`. Every PR used to prepend its
entry there, so any two open PRs conflicted on the same lines. A PR now adds
its own file here, and no two PRs touch the same file.

## Adding an entry

Create `changelog.d/<your-branch-name>.md` (slashes become dashes, e.g.
`pu-term-local.md`) holding your bullet(s) exactly as they would appear under
`[Unreleased]`:

```markdown
- **Terminals on your own computer.** In a session that runs on a Local Environment, the Shell pane now opens a real terminal on that computer.
  - **You approve each terminal.** The pane shows **Approve** / **Deny**.
```

Rules (checked in CI by `scripts/check-changelog-fragments.ts`):

- Start with a top-level `- ` bullet. Nested bullets keep their indentation.
- No blank lines and no headings.
- One file can hold several top-level bullets.

## Assembling

```bash
bun run changelog:assemble --dry-run   # preview the new [Unreleased]
bun run changelog:assemble             # write CHANGELOG.md, delete the fragments
```

Run it when a release is cut, or whenever `CHANGELOG.md` should catch up with
what has merged, and open the result as its own PR (`CHANGELOG.md` plus the
deleted fragments). Fragments go above the existing entries, newest first by
the commit that added them. Until then, unreleased notes are
`CHANGELOG.md`'s `[Unreleased]` plus the files in this directory.

## Correcting an entry already in CHANGELOG.md

The CI check fails any direct edit to `[Unreleased]`. To reword an entry that
is already there, add the `changelog-direct-edit` label to the PR.
