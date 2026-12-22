# Imago (`apps/web/src/imago`)

Imago is PageSpace's interface at `/imago`. It is part of `apps/web`: same build, same middleware,
same session, same `/api/*` routes. Decisions: [ADR 0013](../../../../docs/adr/0013-one-app.md)
(one app) and [ADR 0007](../../../../docs/adr/0007-imago-app.md) (the shell and design system).

Unless the server runs with `IMAGO_ENABLED=true` (only that exact value), every `/imago` route
answers 404 and `/dashboard` stays classic. It is read per request.

## Running it locally

Set `IMAGO_ENABLED=true` in `apps/web/.env.local`, run `bun run dev`, and open
`http://localhost:3000/imago`. `NEXT_PUBLIC_IMAGO_ENABLED=true` (build time) shows "Try Imago" in
classic's user menu.

## Two UIs, one app

- `src/app/(imago)` and `src/app/(classic)` are separate root layouts, so moving between them is a
  full page load and their stylesheets never meet. There is no `src/app/layout.tsx`; each group has a
  catch-all page for its own 404.
- **Paths are written relative to `/imago`.** Import `Link` from `@/imago/routing/link` and the
  router hooks and `redirect` from `@/imago/routing/navigation`: they add and strip the mount point.
  Lint rejects `next/link` and those `next/navigation` exports here.
- **Styling is token-locked.** Lint allows only the Tailwind classes that `src/app/(imago)/globals.css`
  defines. Class strings live in `*-class.ts` modules with exact-string tests.
- `retained/` holds copies of classic screens, and `retained-adapters/` what binds them to Imago.
  They fold back into the originals in IMX-3.4 to 3.9: add no new copies.
  `retained-adapters/retained.generated.css` scopes classic's styles to `.retained-ui`; `bun run
  styles:retained` rebuilds it (dev and build run it for you).

## Tests

```bash
bun run --filter web test:imago              # unit and component suites, no database
bun run --filter web test:imago:integration  # *.integration.test.ts, needs a migrated Postgres
bun run --filter web test                    # classic and Imago
```

Imago has its own vitest configs (`vitest.imago*.config.ts`) and coverage floors. Component tests
render `next/link` directly, so they assert hrefs without `/imago`; `routing/*.test.*` cover the
mount point. Never point the integration suites at a database you want to keep.

## Layout

- `src/app/(imago)/imago/(shell)` holds every stage route under one layout that mounts the shell
  once. Routes are addresses: they render only the object slot's content, and the shell derives the
  stage from the URL. `(shell)/error.tsx` keeps the rail and panes when a route throws.
- `ui/frame` is the shell: rail, panes, drive switcher, and the edge states (`edge-state`,
  `not-found`) that an empty section, a failed request and an unknown id render.
- `ui/{files,messages,tasks}` are the sections, on web's routes through `api/`'s client and SWR.
- Under 600px (`src/imago/ui/frame/phone`) the shell shows one screen, chosen by the URL, running to the
  bottom edge with no bottom bar. Every screen's head starts with Open sidebar, which opens a left
  drawer: the drive switcher and Search, the rail's sections as rows (`railItems` then
  `secondaryItems`), the selected section's own left pane in its `drawer` variant, and the account,
  Notifications and Drive settings at the foot. Tapping another section swaps the list in place;
  tapping the selected one goes to its landing route. Every screen but a chat ends its head with Ask.
  A document's Formatting toolbar stays hidden until the editor has focus, then docks over the
  on-screen keyboard (`visualViewport`). The phone frame has its own palette
  (`src/app/(imago)/theme/phone.css`): inside `[data-tier="phone"]` the shared tokens, and the retained
  surfaces' copies of them on `.retained-ui`, take the app's ice-blue ground (desktop's `--surface`)
  with cool greys in light (a warm charcoal in dark). Raised layers (the chat bubbles, the composer)
  are white and lifted by shadow instead of ruled; sunken and overlay step down from the ground. Retained components reach the frame through the same `phone:` variant
  (`scripts/build-retained-css.mjs`).
