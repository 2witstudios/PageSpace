# Imago (`apps/web/src/imago`)

Imago is PageSpace's interface. It is part of `apps/web`: same build, same middleware, same
session, same `/api/*` routes. Decisions: [ADR 0013](../../../../docs/adr/0013-one-app.md)
(one app) and [ADR 0007](../../../../docs/adr/0007-imago-app.md) (the shell and design system).

## Addresses

Home is `/d` and a drive is `/d/<drive>`; `/account`, `/c`, `/dm`, `/notifications`, `/orgs` and
`/p` sit beside it (`IMAGO_FIXED_ROUTES`). `/imago`, `/dashboard` and `/settings` are old addresses
and redirect. `packages/lib/src/imago/imago-routes.ts` is the only module that knows any of this.
To add an area at the root, add its name there: `routing/fixed-routes.guard.test.ts` fails until the
middleware's matcher, `next.config.ts` and the sign-in allow-list agree.

Run `bun run dev` and open `http://localhost:3000/d`.

## Two UIs, one app

- `src/app/(imago)` and `src/app/(standalone)` are separate root layouts, so moving between them is a
  full page load and their stylesheets never meet. There is no `src/app/layout.tsx`; the
  catch-all 404 page is Imago's.
- **Paths are Imago's own:** `/` is home and `/<drive>/files` a drive's files, with no `/d`. Import
  `Link` from `@/imago/routing/link` and the router hooks and `redirect` from
  `@/imago/routing/navigation`: they turn these into browser addresses and
  back. Lint rejects `next/link` and those `next/navigation` exports here.
- **Styling is token-locked.** Lint allows only the Tailwind classes that `src/app/(imago)/globals.css`
  defines. Class strings live in `*-class.ts` modules with exact-string tests.
- `retained/` holds copies of the old interface's screens, and `retained-adapters/` what binds them to Imago.
  They fold back into `src/components`, `src/hooks` and `src/lib` in IMX-3.4 to 3.9: add no new copies.
  The channel, thread and DM screens already have.
  `retained-adapters/retained.generated.css` scopes `src/app/globals.css` to `.retained-ui`; `bun run
  styles:retained` rebuilds it (dev and build run it for you).

## Tests

```bash
bun run --filter web test:imago              # unit and component suites, no database
bun run --filter web test:imago:integration  # *.integration.test.ts, needs a migrated Postgres
bun run --filter web test                    # every web suite, Imago's included
```

Imago has its own vitest configs (`vitest.imago*.config.ts`) and coverage floors. Component tests
render `next/link` directly, so they assert Imago's own paths; `routing/*.test.*` cover the
browser addresses. Never point the integration suites at a database you want to keep.

## Layout

- `src/app/(imago)/(shell)` holds every stage route under one layout that mounts the shell
  once. Routes are addresses: they render only the object slot's content, and the shell derives the
  stage from the URL. `(shell)/error.tsx` keeps the rail and panes when a route throws.
- `ui/frame` is the shell: rail, panes, drive switcher, and the edge states (`edge-state`,
  `not-found`) that an empty section, a failed request and an unknown id render.
- `ui/{files,messages,tasks}` are the sections, on web's routes through `api/`'s client and SWR.
- The server cannot measure the window, so it draws the phone or the desktop frame, whichever this browser last had
  (the `imago-tier` cookie), else its user agent's (`ui/frame/viewport/served-tier.ts`). Read the tier
  only through `useViewportTier()`, which hydrates on that same guess; a wrong one shows plain ground
  until then (`theme/phone.css`), never the other frame.
- Under 600px (`src/imago/ui/frame/phone`) the shell shows one screen, chosen by the URL, running to the
  bottom edge with no bottom bar. Every screen's head starts with Open sidebar, which opens a left
  drawer: the drive switcher and Search, the rail's sections as rows (`railItems` then
  `secondaryItems`), the left pane of the section the URL is in, in its `drawer` variant, and the
  account, Notifications and Drive settings at the foot. One rule, as on the desktop rail: the sidebar
  navigates and the middle follows. Every section row and list row is a destination that opens in the
  middle and closes the drawer; the drawer keeps no section of its own. A followed row shows its destination
  at once, on every tier, with Loading… until the route lands (`shell/followed-path.ts`). Chat's row opens
  the chat, and the history button beside it the list of chats (`?list=chats`). Over the section's list
  sits Recent (`phone/recent`): the five things used last, whatever their section, from lists the server
  already filters, picked once per opening. `ListBody` keeps each screen's scroll position. From 600px up the
  rail's tile for the section you are in shows or hides its list and leaves the open page alone. Every screen but a chat ends its head with Ask.
  A document's Formatting toolbar stays hidden until the editor has focus, then docks over the
  on-screen keyboard (`lib/native/keyboard-viewport.ts`: the keyboard plugin's events in the iOS app,
  `visualViewport` elsewhere). In a browser the frame is sized to what the keyboard leaves; in the iOS
  app it keeps its size, and the composer or the toolbar is lifted (`lib/native/keyboard-lift.ts`):
  give a new composer `data-keyboard-foot`, and its
  thread's content `data-keyboard-thread`. The phone frame has its own palette
  (`src/app/(imago)/theme/phone.css`): inside `[data-tier="phone"]` the shared tokens, and the retained
  surfaces' copies of them on `.retained-ui`, take the app's ice-blue ground (desktop's `--surface`)
  with cool greys in light (a warm charcoal in dark). Raised layers (the chat bubbles, the composer)
  are white and lifted by shadow instead of ruled; sunken and overlay step down from the ground. Retained components reach the frame through the same `phone:` variant
  (`scripts/build-retained-css.mjs`).
