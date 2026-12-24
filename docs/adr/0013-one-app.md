# ADR 0013 — One app: Imago moves into apps/web and replaces classic

- **Status:** Accepted (owner direction 2026-12-19). Supersedes ADR 0007's D-A (Imago as a separate app) and its §9 deferrals; keeps ADR 0007's D-B (no new auth), D-C (the design system), D-D (built-in Imago agents) and D-E (drive-scoped agent workspaces).
- **Date:** 2026-12-21
- **Deciders:** Jono (owner), 2026-12-19: "I want to make imago the default ui and move away from classic pagespace", then: "whats the cleanest longterm way … just getting rid of imago as a separate app and literally replacing existing classic?", then: "plan to get everything on to imago". The plan's DEC-X1..DEC-X9 are its defaults, recorded here as decided unless the owner changes one. **Amended 2026-12-22:** the owner withdrew DEC-X7, the Classic fallback ("that seems like antithetical to the single app/no backwards compatibility requirement. classic shouldnt exist anymore"); §6 has the replacement.
- **Related:** ADR 0007 (the Imago app; this ADR supersedes part of it), ADR 0010 (amends ADR 0007's approvals line), plan "Plan — Imago everywhere" (`cxasnpkwwpkrjzwefdpk1ny6`, code `IMX`, task IMX-0.1 `c9x6x5domwum1xmu56504nvx`), decision record "Plan: Imago Rewrite — Architecture, Scope & Decisions" (`cvcgrh9zw4le485vo9foq540`). House style: ADR 0003.
- **Numbering:** the plan names this ADR 0012, its next free number when it was written. ADR 0012 has since been taken by `0012-account-scripts.md`, so this is 0013 (highest + 1).
- **Frozen surface:** one Next app, `apps/web`, serves the API, the edge pages and one UI, Imago; classic's UI layer is deleted; every URL that ever existed redirects permanently; one assistant pipeline (page chat on the built-in Imago page); one PR per phase against master.

## Question

ADR 0007 brought Imago in as a separate app, `apps/imago` at `/imago`, beside classic and behind a flag, and put off everything that would retire classic to "a cutover epic". Imago is now live. The owner wants it to be the only UI. Should Imago stay a second app over `apps/web`'s API, with `apps/web` shrinking to API-only, or should PageSpace become one app again? And in what order does classic go away without anybody losing a link, a conversation or their way around?

## Decision (summary)

**PageSpace becomes one app. Imago moves into `apps/web`, classic's UI is deleted, and Imago is the default and then the only UI, on every surface (DEC-X1).** The switch comes first, with `apps/imago` unchanged (DEC-X2): sign-in lands in Imago and classic URLs redirect. Every client follows: desktop, then iOS and Android after a device check. Then Imago moves into `apps/web` under its own root layout and the retained copy folds back into its originals. Then Imago moves to the root and classic is deleted. Last, every client talks to one assistant pipeline and the global pipeline is deleted. Nobody loses anything on the way: old links redirect, assistant history moves with its owner, and people are told once what changed.

---

## 1. What the owner decided

From the owner's messages of 2026-12-19, recorded on the plan:

- **Imago is the default UI**, and PageSpace moves away from classic: classic stops existing as a product.
- **The cleanest long-term shape**: Imago is no longer a separate app; it literally replaces classic.
- **Everything moves**: every person on every surface (web, desktop, iOS, Android, tenant and on-prem) opens PageSpace and gets Imago.
- **People are told** with "a brief animated tooltip or onboarding or just a blog post" (DEC-X6, §6).

In copy after the switch, "PageSpace" names the UI and "Imago" names the assistant (the built-in `AI_CHAT` page of ADR 0007 D-D). Code keeps the two apart.

## 2. Decision D-A′ — one Next app, `apps/web` (supersedes ADR 0007 D-A)

- **`apps/web` is the only Next app**: the API (`/api/*`), sign-in and the other edge pages, and one UI, Imago. One middleware, one session check, one Docker image, one deploy target. No same-origin proxy, no `/api` rewrite in dev, and no `ADDITIONAL_ALLOWED_ORIGINS` entry for a sibling app.
- **Imago moves in, not the other way round (DEC-X1).** The alternative was `apps/web` becoming API-only beside `apps/imago`. It loses because of the retained copy: `apps/imago/src/retained` is a copy of about 970 classic files (editors, sheets, canvas, channels, chat input, tool renderers), 671 of which have drifted from their originals in `apps/web/src`, and 55 of whose originals no longer exist. A copy can only collapse into its originals when both live in one app, and `apps/web` already holds the API, the edge pages and the originals.
- **Each feature view exists once.** A document, sheet or channel view is one component in `apps/web/src/components`, composed by the Imago shell. No copy, no provenance manifest (`docs/imago/reuse-*`), no port script (`apps/imago/scripts/port-*.py`).
- **Imago gets its own root layout in `apps/web` (DEC-X4)**, `apps/web/src/app/(imago)/`, so moving between classic and Imago is a full page load and the two stylesheets never meet. The retained CSS build (`apps/imago/scripts/build-retained-css.mjs`, which compiles classic's `globals.css` over an explicit `@source` scan of retained code and reads `--text-2xs` and `--text-chat` from Imago's own `globals.css`) moves to `apps/web/scripts` with the same approach, but its paths are repointed: its inputs resolve relative to `apps/imago` today, and once both apps share `apps/web` classic's stylesheet and Imago's stylesheet must stay two separate files. ESLint's `better-tailwindcss` rules apply to Imago's folders only.
- **One styling system in the end state**: ADR 0007 D-C's token-locked Tailwind 4. Feature components still on shadcn classes keep their own compiled stylesheet, scoped to feature surfaces, until they are restyled. That is styling debt, not a second app.
- **Imago lands at the root (DEC-X5).** Drives are at `/d/[driveId]/…`, DMs at `/dm`, account at `/account`. Not `/[driveId]` at the root: that would share one namespace with `/api`, `/auth`, `/settings` and every future fixed route.
- **At a path both UIs serve, Imago's implementation wins.** Classic already serves `/account`, `/notifications`, `/orgs` and `/p/[pageId]` at the root, and Imago's `(shell)` has routes of the same names. Phase 4 deletes classic's pages at those paths along with `/dashboard` and `/settings`, so no path resolves to two route groups. `/settings/*` redirects to its Imago equivalent, and no surviving page redirects back to `/settings`, which would loop. The same holds for API routes: Imago's own `api/*` routes (`health`, `prefetch-document`) fold into `apps/web`'s `/api` when it moves in, and `apps/web`'s existing `/api/health` wins.
- **Every URL that ever existed redirects permanently** to its root equivalent, with the query string kept: `/dashboard/*`, `/imago/*`, `/settings/*`. Those links live in emails, bookmarks, native shells and other people's documents. Redirect maps are pure functions, tested over every classic route shape.

Why: every feature fix lands once. The separation also cost a second middleware and session check, a second image, Fly app, Caddy block and CI matrix entry, the `/imago` basePath, the dev proxy, and `retained-adapters/navigation.ts` translating URLs between two schemes. DEC-C13 and DEC-C14 (edge pages and consent can't move into Imago) existed only because of the separation.

## 3. What this keeps from ADR 0007

| ADR 0007 | Here |
|---|---|
| D-B — no new auth | **Kept, and simpler.** The shared `session` cookie and `validateSession(token, { expectedType: 'user' })` stay; with one app there is one middleware and no cross-app `next` allow-list entry for `/imago`. No token type, session store or permission path is added. |
| D-C — design system, token-locked | **Kept.** It becomes the one styling system (§2). |
| D-D — built-in Imago agent in the Home drive on `runPageChatTurn` | **Kept, and becomes the only assistant** (§5). |
| D-E — drive-scoped `agent_workspaces` | **Kept, and finished** in phase 5. Only its step 1 has shipped; the backfill, the `NOT VALID` check, `NOT NULL` and removing the null-drive branches all land there (§5). |
| §8 — DEC-6, the rail and the overflow | **Kept** for the rail. The overflow's deep links "into classic for the current drive" are not: from phase 1 Imago never sends anyone to classic (§4). |
| DEC-10 — no per-user preference | **Kept.** There is no preference of any kind: DEC-X7's Classic fallback is withdrawn (§6). |
| §10 — open questions | **Still open**, except where this ADR answers them. |
| D-F — the `pu/imago` integration branch | **Not used here.** One PR per phase against master: phase 1 is a flip and phases 3–5 each ship alone (§7). |

## 4. What this supersedes in ADR 0007 §9

| ADR 0007 deferred | Now |
|---|---|
| Global pipeline deletion (DEC-3) | **Done here**, phase 5 (§5). |
| Classic's driveless layer, `/dashboard/*`, `lib/dashboard/focus.ts` | **Deleted** in phase 4 with the rest of classic's app layer. The `context: 'user'` aggregate APIs stay: Imago's All drives uses them. |
| Mobile (DEC-4): native wrappers keep loading `/dashboard` | **Moves** in phase 2, after a device check of Imago's phone tier (DEC-X9). |
| Surfaces opening in classic from an object card (DEC-9) | **Gone.** Imago's page view renders every page type; the classic handoff (`ui/files/classic-handoff/`, `classicHref`) is deleted (IMX-1.6). |
| Production infra beyond routing `/imago` | **Collapses.** The imago Fly app, its image, CI entry and compose service and the Caddy `@imago` block are removed once `apps/web` serves Imago (phase 3). |
| Unified messaging tables; native SwiftUI clients; composer @-mentions, /-commands, attachments and dictation (DEC-7); collaborative (yjs) editing | **Still deferred.** None is needed to retire classic. |

## 5. Decision D-G — one assistant pipeline

- **Page chat on the built-in Imago page is the only assistant pipeline.** Web, desktop, mobile, MCP and CLI all chat through it (IMX-5.2), which lifts ADR 0007's frozen wire contract on `/api/ai/global/*`.
- **History moves with its owner (DEC-X8).** A re-runnable backfill moves each owner's `'global'` conversations to their Imago page with history intact (IMX-5.3), rather than archiving them read-only, so people keep their assistant history in the one place it now lives.
- **`agent_workspaces.driveId` becomes `NOT NULL`, all four steps of ADR 0007 D-E.** Only step 1 has shipped: new assistant sessions get the owner's Home drive. The column is still nullable (`packages/db/src/schema/agent-workspaces.ts`), and when this ADR was written neither the backfill nor the `CHECK ("driveId" IS NOT NULL) NOT VALID` existed in any migration (IMX-5.0 adds both in 0411). Phase 5 therefore runs, in order: a re-runnable backfill of existing null rows into each owner's Home drive, which raises rather than skips when an owner has no Home drive, together with the `NOT VALID` check; a production release, with IMX-0.2's count confirming zero nulls; a `bun run db:generate` migration that validates the check and sets `NOT NULL` (IMX-5.1); and deleting the null-drive branches across lib, billing, sandbox storage, realtime, AI tools and routes. No migration may assume the check already exists.
- **Assistant settings are kept.** `global_assistant_config` is not only the global pipeline's: both assistants read the user's saved default environment, integration filters (`enabledUserIntegrations`, `inheritDriveIntegrations`) and per-drive overrides from it (ADR 0007 D-D). Before the table is dropped, a re-runnable backfill moves those settings to where the Imago assistant reads them, or the table is kept and renamed as the assistant's config. It is never dropped with a user's settings in it.
- **Then the global pipeline goes**, once no caller is left (IMX-5.4): `global-chat-turn.ts`, `/api/ai/global/*` and the `'global'` conversation type, then `global_assistant_config` once its settings have moved.

## 6. Decision D-H — the switch, and telling people

- **Flip before merge (DEC-X2).** Phase 1 makes Imago the default with `apps/imago` as it is: sign-in with no `next` lands in Imago, the Imago-styled edge pages ship (`NEXT_PUBLIC_IMAGO_V3_AUTH`), `/dashboard` URLs redirect to their Imago equivalents, Imago's settings open account, billing, integrations and agent accounts inside Imago, a user without a Home drive gets one provisioned instead of a fallback to classic, and every link PageSpace generates (emails, notifications, mentions, share links, desktop approval) points at Imago. People get Imago now; the product switch never waits on internal work.
- **The switch follows where Imago is served.** Each phase 1 change (the sign-in landing, the `/dashboard` redirects, and the links `apps/web` builds, such as `resolveDestination` for notifications and email) applies only on a deployment that serves Imago. `apps/web` has no such gate today: `IMAGO_ENABLED` is read only by `apps/imago`, and `apps/web`'s `NEXT_PUBLIC_IMAGO_*` flags are fixed when the image is built. So phase 1 adds a runtime server-side flag that `apps/web` reads, set on every deployment that serves Imago. Cloud switches in phase 1, on-prem in phase 2, and tenants once phase 3 serves Imago from the web image. Until then a tenant keeps classic's landing and links, so no link sends a tenant user to an Imago UI their deployment does not serve.
- **No way back to classic (DEC-X7 withdrawn, 2026-12-22; IMX-4.5).** DEC-X7 kept a Classic link in the avatar menu until phase 4. It is gone, with "Try Imago", the `ps_ui` cookie and `?ui=`. Where a deployment serves Imago, every page of the classic UI redirects to its Imago screen, or the nearest one, for page loads and soft navigations alike (`imagoPathForClassic`, `decideDashboardRoute`, and `ClassicGate` in classic's layouts for requests the middleware does not see). The sign-in handoffs that used to land on `/dashboard` finish on edge pages, `/auth/desktop-exchange` and `/auth/reauthenticate`. Classic still renders only on a deployment that does not serve Imago (tenants, until IMX-3.10). Its code is deleted in phase 4. (Done since: IMX-4.3 deleted classic's pages, `ClassicGate` and the switch that served them to tests. The addresses still redirect, from a list the tests hold.)
- **Told once (DEC-X6).** One dismissable "new PageSpace" card on the first visit after the switch, which links a blog post and a "Where did X go?" page mapping classic places to Imago places, and never shows again. No animated multi-step tour: Imago is meant to explain itself, and tours are skipped.
- **Clients.** Desktop starts at Imago for both identities and opens environment approval in Imago (phase 2). iOS and Android move only after a person confirms the phone tier on an iPhone and an Android phone (DEC-X9).
- **Deployments.** On-prem flips in phase 2, because its compose already has an imago service. Tenants stay on classic until the web image serves Imago (phase 3, IMX-3.10); no imago service is added to the tenant compose, because phase 3 would remove it again (DEC-X3).

## 7. Order

| Phase | What ships | Waits for |
|---|---|---|
| 0 — Decide | This ADR (IMX-0.1); production counts of users without a Home drive or Imago page and of null `agent_workspaces.driveId` rows (IMX-0.2). | — |
| 1 — Imago is the default | §6's flip, with `apps/imago` unchanged, on deployments that serve Imago (cloud); deployed once IMX-0.2 is clean (IMX-1.10). | — |
| 2 — Every client opens Imago | Desktop, on-prem, then iOS and Android after the device check. | phase 1 |
| 3 — One app | Imago served by `apps/web` from its `(imago)` root layout, still at `/imago`; the imago service retired; the retained copy folded back into the originals one feature area at a time (IMX-3.4–3.9, separate PRs allowed); tenants get Imago. | can run beside phase 2 |
| 4 — Imago at the root, classic deleted | Root URL scheme, permanent redirects, classic's app layer (`app/dashboard`, `app/settings`, and classic's root `account`, `notifications`, `orgs` and `p/[pageId]` pages, `components/layout`'s sidebars, right panel and `GlobalAssistantView`, `lib/dashboard/focus.ts`, classic-only stores), and the flags `IMAGO_ENABLED`, `NEXT_PUBLIC_IMAGO_ENABLED`, `NEXT_PUBLIC_IMAGO_V3_AUTH` deleted; e2e drives Imago routes only. | phases 1–3 |
| 5 — One assistant pipeline | §5. | IMX-5.1 on IMX-0.2; IMX-5.4 on IMX-5.2 and IMX-5.3 |

One PR per phase, against master; there is no integration branch.

## 8. The rule from now on

No work deepens the separation:

- **No new retained copies**, and no tenant imago service. One exception (IMX-4.5): drive Environments and Claimed agents had no Imago screen when classic stopped being reachable, so their components were copied rather than lost; `docs/imago/reuse-inventory.md` lists them, and phase 3 folds them back with the rest.
- **A change to a retained feature is made in the `apps/web` original and re-copied**, never in the copy alone, until phase 3 deletes the copy.
- **Nothing new links into classic.** New Imago surfaces are built in Imago, not as deep links to `/dashboard`.

## 9. Open questions (not decided here)

- Whether shadcn-styled feature components are restyled to Imago's tokens inside this epic or after it. Default: after it; this epic only removes the copies.
- ADR 0007 §10's: which renames of shipped surfaces stand, Plugins vs Connections, and the design system's internal codename.

## 10. Consequences

- The monorepo loses a service: `apps/imago`, its Dockerfile, its CI matrix entry, its compose service, `PageSpace-Deploy/fly/fly.imago.toml` and the Caddy `@imago` block.
- `apps/web` gains Imago's `ui/`, `lib/` and `realtime/` under its own root layout and loses classic's app layer. The API is untouched; the edge pages keep their routes in Imago's style.
- Every feature view has one implementation. The 970-file retained copy, the reuse manifest and the port scripts are deleted.
- Every URL in circulation keeps working through permanent redirects, so the redirect maps are permanent code.
- Tenants and on-prem get Imago from the same code and image path as cloud, in a later phase (on-prem in phase 2, tenants in phase 3, §6); tenant deployments never gain an imago service.
- The global chat pipeline, the `'global'` conversation type and `global_assistant_config` are deleted; desktop, mobile, MCP and CLI move to page chat on the built-in Imago page, and assistant history moves with them.
- `agent_workspaces.driveId` is `NOT NULL` and every null-drive branch is gone.
