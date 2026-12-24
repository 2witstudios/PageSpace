# PageSpace

AI-native knowledge management platform. bun workspace + Turbo monorepo.

## Monorepo Layout

```
apps/            web (Next.js 15; Imago, the UI, is src/app/(imago) + src/imago: /d, with
                 /account, /c, /dm, /notifications, /orgs and /p beside it),
                 realtime (Socket.IO), processor (file processing),
                 control-plane (billing/provisioning), admin (Next.js, port 3005),
                 marketing, atlas (React Flow viz), desktop (Electron),
                 ios/android (Capacitor), e2e (Playwright)
packages/        db (Drizzle/Postgres), lib (auth, permissions, services, integrations)
infrastructure/  Tenant deployment scripts, Docker Compose configs, Traefik
scripts/          Backfill scripts, changelog assembler, coverage tools
changelog.d/     Per-PR changelog fragments (see changelog.d/README.md)
```

## Critical Rules

- **Code changes come from a `pu`-spawned agent in its own `pu` worktree.** Never edit in the main checkout: `pu spawn '<task>' --name <task> --base origin/master` and let that agent do the work. Never reach into a worktree from outside. Never `git worktree add` or Claude Code worktrees (`EnterWorktree`, `isolation: "worktree"`, `.claude/worktrees/`): the person can't see those in `pu`. AGENTS.md §0.1.
- **Cloud sessions (`CLAUDE_CODE_REMOTE=true`) are the exception.** No `pu` there: the session is the isolated worktree, so edit, test and commit directly on its branch and ignore the `pu spawn`/`pu send`/`pu status` and main-checkout rules above and below. Still never `git worktree add` or Claude Code worktrees. All other rules still apply. AGENTS.md §0.
- **"Spawn an agent to do X" means pass X on verbatim.** `pu spawn '<the request as given>' --name <task> --base origin/master`, with no discovery and none of your own context added. The spawned agent does its own discovery. AGENTS.md §0.2.
- **Never a blank worktree.** No `pu spawn --agent terminal` or prompt-less spawn to get an empty worktree that someone edits from outside. Every worktree has an agent working its task. AGENTS.md §0.3.
- **bun only**. Never npm/pnpm. Bun workspace breaks otherwise.
- **Next.js 15 async params**: `params` in dynamic routes are Promises. Always `await context.params`. Destructuring without await = silent runtime bug.
- **Migrations**: Never edit SQL in `packages/db/drizzle/`. Run `bun run db:generate` from schema changes.
- **No `any` types**. TypeScript strict mode.
- **Message content**: Use `parts` array structure. See `packages/lib/src/types.ts`.
- **Permissions**: Use centralized functions from `packages/lib/src/permissions/`. Never roll your own.
- **UI refresh protection**: Components editing/streaming content must register with `useEditingStore` (`apps/web/src/stores/useEditingStore.ts`) to prevent SWR clobbering and auth refresh interruption.
- **Changelog**: User-visible changes get a fragment, never a direct edit to `CHANGELOG.md`. Add `changelog.d/<branch-name>.md` (slashes → dashes) holding your bullet(s) exactly as they would sit under `## [Unreleased]`. CI fails a PR that edits `[Unreleased]` by hand. Unreleased notes = `CHANGELOG.md` `[Unreleased]` + `changelog.d/*.md`; `bun run changelog:assemble` folds them in. See `changelog.d/README.md`.

## Deployment Modes

`DEPLOYMENT_MODE` env var controls feature gating (`packages/lib/src/deployment-mode.ts`):

- `cloud` (default) — SaaS. Full features, Stripe billing.
- `tenant` — Dedicated-image cloud. Same feature set as cloud; different infra topology and billing path (control plane, not Stripe).
- `onprem` — Self-hosted. No external integrations (OAuth, Google Calendar, external AI). Password auth, local AI only.

Guard selection: use `isOnPrem()` to gate integrations. `isBillingEnabled()` gates billing (false for onprem + tenant). Never use `!isCloud()` to gate integrations — it incorrectly restricts tenant.

## Key Source Locations

| Area | Path |
|------|------|
| Page types enum | `packages/lib/src/utils/enums.ts` |
| Permissions | `packages/lib/src/permissions/` |
| Auth (tokens, sessions) | `packages/lib/src/auth/` |
| Compliance (GDPR, PII, retention) | `packages/lib/src/compliance/` |
| Encryption (field-level, blind index) | `packages/lib/src/encryption/` |
| UI refresh protection | `apps/web/src/stores/useEditingStore.ts` |
| Integrations (GitHub, Calendar, OAuth) | `packages/lib/src/integrations/` |
| DB schema | `packages/db/src/schema/` |
| Services | `packages/lib/src/services/` |
| Deployment mode | `packages/lib/src/deployment-mode.ts` |
| AI provider setup | `apps/web/src/lib/ai/` |
| Real-time events | `apps/realtime/src/` |

## Commands

```bash
bun run dev                # All services (excludes control-plane)
bun run build              # All apps (Turbo)
bun run typecheck          # TypeScript across monorepo
bun run lint               # All apps
bun run test               # All tests (with DB setup)
bun run test:unit          # Unit tests only
bun run test:security      # Security tests
bun run db:generate        # Generate Drizzle migrations
bun run db:migrate         # Run migrations
```
