# Agent Skills — discoverable, loadable, discardable capabilities

Status: shipped (first iteration). Companion to `universal-commands-ux.md` and
`universal-commands-palette-readiness.md` — this spec resolves the palette memo's
deferred §2 question (model-side command discovery) with the shape that memo
recommended.

## The capability primitive

Tools, built-in skills, and user/drive commands are one primitive —
`{ name, kind: 'tool' | 'skill', description }` — with three verbs:

| Verb | Tools | Skills / commands |
|---|---|---|
| **Discover** | names-by-category listing (search exposure mode) + `tool_search` | SKILLS catalog (stable prompt) / AVAILABLE COMMANDS (volatile) + the same `tool_search` |
| **Load** | `tool_search` → parameter schema | `load_skill` → instruction body as a tool result |
| **Act** | `execute_tool` / direct call | model follows the instructions; child resources via `read_page` |

A skill is a Universal Command with a code-shipped body: built-in skills are
`BUILTIN_COMMANDS` entries with `kind: 'skill'`
(`packages/lib/src/commands/command-core.ts`), so the `/` picker, `/help`,
chip invocation, precedence resolution (`builtin > user > drive`), and
`RESERVED_TRIGGERS` all consume one registry by construction. User/drive
commands are model-loadable through the same path without any migration.

Namespace note: the four skill triggers are newly claimed built-in names.
`RESERVED_TRIGGERS` blocks NEW user/drive commands with those names, and any
pre-existing command named `canvas-websites` / `spreadsheets` /
`task-management` / `writing-documents` becomes permanently shadowed
(builtin wins precedence; the picker shows the dimmed shadow row). Run the
pre-ship collision query from the PR before deploying.

## Architecture (three tiers, per the Agent Skills open standard)

**Tier 1 — metadata catalog.**
- Built-in skills render as a `SKILLS:` section appended to the **stable
  system prompt** (`buildBuiltinSkillCatalog`,
  `apps/web/src/lib/ai/core/skill-catalog.ts`). Eligibility gates run before
  any token is spent: the agent must have `load_skill`, and each skill's
  `requiredTools` must intersect the agent's tools (`isSkillEligible`,
  hasAny semantics). The section varies only with tool configuration —
  stable per conversation, prefix-cache-safe. It applies uniformly,
  including custom-systemPrompt agents (capability metadata, not behavior).
- User/drive commands render as an `AVAILABLE COMMANDS:` section on the
  **volatile turn context** (last user message — never the system prompt;
  the list is per-viewer and edit-churned). Budgeted at ~2k chars with a
  deterministic degradation ladder: 200-char descriptions → 80-char →
  names-only → capped name list + omission note. Names never silently
  vanish inside the cap. Zero standing cost for users with no commands.
- `tool_search` searches the whole corpus (deferred tools + built-in skills
  + sanitized command entries) and returns kind-tagged results with
  `load_skill("name")` pointers.

**Tier 2 — `load_skill`** (`apps/web/src/lib/ai/tools/skill-tools.ts`, a
core tool: upfront in search exposure mode, retained in read-only mode).
Resolution is trigger-based against the same precedence-resolved list as the
picker; built-ins return the code body via `resolveBuiltinInjection`,
user/drive commands go through `resolveCommandInjectionById` — the exact
hostile-input pipeline the chip path uses (shape validation, owner/member
gate indistinguishable from not_found, enabled/trash checks, use-time
`canUserViewPage`). The result is a **tool result** (streamText's only
mid-stream injection channel; append-only, prefix-cache-safe) wrapped in
`<skill_instructions>` framing — tool output is weighted as information by
default, so the framing is load-bearing. Same 60k truncation contract and
listed-not-loaded child manifest as chip injection
(`buildSkillLoadResult`, command-processor.ts). Failures degrade to soft
error strings (including missing auth context); a load can never fail the
turn.

**Discovery vs. load.** `requiredTools` gates DISCOVERY only (catalog
listing, slim prompt pointers, search corpus) — never load-by-name. An agent
that explicitly asks for a skill gets it regardless of its allowlist: the
body is knowledge, and refusing would contradict prompt pointers that
survive tool filtering. The same stance applies to chip invocation: a
`/spreadsheets` chip injects the body even for an agent without
`edit_sheet_cells` (the user asked; the model sees tool rejections it can
report rather than a silent skip). Chip injections are **turn-volatile** —
they ride the volatile turn context and are absent from later turns'
history; the injected block therefore ends with a `load_skill("trigger")`
re-load pointer, the chip-path twin of the elision stub.

**Tier 3 — resources.** The entry page's direct children are listed, never
bulk-loaded; the model reads them with `read_page` on demand (already
elidable).

## Skill router (off by default)

`apps/web/src/lib/ai/chat-pipeline/turn-skills.ts` builds the per-message
context of a page, Imago or global turn. With the `skill_router` feature flag
off, which is the default, that context is unchanged and nothing is called.

For a person an admin turned it on for, one request to a decision model
(TypeSafe Jev 1.14 on OpenRouter, zero data retention, no fallback) asks yes/no
about each permitted, unpinned skill the conversation doesn't already hold. Up
to two that score at least 0.85 have their bodies added after the command
catalog, resolved through `load_skill`'s own checks.

- **It can only add.** Both catalogs above stay in the prompt. After 250 ms, on
  an error, or if any checkpoint answers other than the one the threshold was
  fitted on, the turn is sent exactly as it would be without the router.
- **At most 40 skills per call.** An agent with more is not routed at all, and
  the log says so.
- **No call** on-prem, in a new person's first conversation (its procedure must
  not be contradicted), on a turn that runs on the person's own model key, or when
  any org whose content they can reach restricts models or providers: orgs they
  belong to, and orgs of drives they own, joined, were shared a page from or see
  calendar events of, and of drives the agent was added to
  (`skill-router/access.ts`).
- **A skill's description is read by the model**, so a drive member who writes
  one can sway the choice, within the reader's permitted skills and two per turn.
- **Judging it live.** `skill router: decided` logs the choice, every score,
  latency, tokens and cost. `skill router: turn finished` logs what was
  injected, how long the turn waited, the cost, and which skills the model then
  loaded itself. Ids and numbers only. PageSpace pays for the call; no one's
  credits are used.
- **Not used on voice calls.**

The threshold comes from a 540-turn bake-off on placeholder descriptions, asking
about ten skills an embedding shortlist chose (87.4% precision, 28.5% recall
held out). Asking about every skill in one call is unmeasured, for both
accuracy and latency, so treat the threshold as a starting point. The bake-off code is at commit `3289dc0ce6`.

## Discard

`load_skill` is in `DEFAULT_ELIDABLE_TOOLS`
(`packages/lib/src/ai/tool-result-eliding.ts`): stale loads collapse to the
deterministic stub ("call load_skill again with the same arguments"), which
is exactly true — loads are stateless and re-fetchable, deliberately without
an "already loaded" dedup short-circuit. `protectMostRecentByArgs` keeps the
**newest load per skill** un-elided regardless of the boundary (the Agent
Skills standard requires active skill instructions to survive pruning);
superseded loads of the same skill decay normally. Skill payloads are
ordinary tool results, so `prepareHistoryForModel` token budgeting counts
them with no extra seam.

## Bodies

Code-shipped markdown modules in `apps/web/src/lib/ai/skills/bodies/`
(server-only — command-core is client-imported and must not carry them),
guard-tested < 500 lines / < 20k chars, each source-verified against the
code it describes:

| Skill | Encodes |
|---|---|
| `canvas-websites` | iframe sandbox + CSP reality, theme bridge, `/dashboard/{driveId}/{pageId}` link convention, publish rewriting, verbatim `formHtml` rule |
| `spreadsheets` | SheetDoc format, complete formula function table, cross-sheet refs (incl. the stored-error quirk), `#ERROR`/`#CYCLE` semantics |
| `task-management` | linked TASK_LIST child pages, status slug groups, `SUBTASKS_INCOMPLETE` do-not-retry, agent assignees, triggers |
| `writing-documents` | HTML vs markdown content modes, line-numbered read→edit workflow, `inserted: false` pitfall, mention syntax |
| `code-your-own-tools` | with an environment (cloud sandbox or the user's computer via `list_environments`) write a script, test it on real input, save it as a CODE page + `create_command`; what persists in `/workspace`, long jobs in shells, authenticated calls through `http_request` + accounts |
| `tool-calling` | `execute_tool` envelope, `select:` before first use, exact param names, silently dropped optional keys, per-error recovery, two identical failures ⇒ change approach, reach checks before "I can't", never record a negative capability in Agent Memory |
| `page-editing` | duplicate check before `create_page`, sequential writes per page, `endLine` + `expectedTotalLines`, whole-element HTML/CANVAS replaces, refusal handling, restore before move |
| `verify-before-done` | read back writes, ids only from tool results, counts backed by results, gates must pass, deliverable on the page, closing message shape |
| `find-anything` | search escalation ladder, type filters, other drives, trash + `restore_page`, conversations |
| `build-an-app` | sandbox setup, TASK_LIST plan, git_*/gh_* with a branch first, builds in `spawn_shell`, dev-server preview on known ports, workers via `spawn_session`, hosting (no agent tool: `ssh_exec`, the user's computer, or a CANVAS) |
| `website-or-form` | CANVAS pages in a site folder, `generate_image`, `provision_form_target` → SHEET, inter-page links, publishing is the user's click |
| `dashboard-and-reports` | SHEET data, source routes (`web_fetch`, `http_request`, sandbox), inline-drawn CANVAS or DOCUMENT view, `create_workflow` refresh from a self-contained instruction page, snapshots and republish |
| `custom-agent` | AI_CHAT page + `update_agent_config`, Agent Memory, knowledge pages, testing with `spawn_session`, accounts added by a person, teams via sessions and CHANNEL pages |

The foundation skills above are quick SOPs (150-300 words) selected per turn
by the skill router. Each description is a classifier label (it starts with
"Use when"); the router matches on name and description only. Example requests
were tried and left out: they lowered set F1 for 2 of 3 routers. The mechanics four come
from an audit of 556 real agent conversations; inline-instructions points at
each one where its failure happens (WORKSPACE RULES, SEARCH, AFTER TOOLS),
gated by the same `isSkillEligible` check as the PAGE TYPES pointers. The
longer skills (`canvas-websites`, `spreadsheets`, `sandbox-environment`,
`local-computer`, ...) are deeper references the SOPs point at. Riteway
scenarios for each SOP live in `apps/web/ai-evals/<trigger>/`.

Descriptions follow the trigger formula (third person, what + when, user
vocabulary front-loaded) and pass `validateCommandDescription`. Where a
skill covers inline-instructions text verbatim-or-better, the always-on
bullet slimmed to a pointer (full text remains the fallback for agents
without `load_skill`).

## Starter skills (seeded, user-owned)

A second tier, distinguished by **ownership, not implementation**. A built-in
skill teaches PageSpace's own mechanics (how a CANVAS page works, what
`SUBTASKS_INCOMPLETE` means) — users have no reason to edit those and a deploy
is the right way to change them. A **starter skill** is methodology, where the
useful property is that the user can disagree with it and rewrite it.

Starter skills are therefore seeded once as real pages and then belong to the
user: registry in `packages/lib/src/commands/starter-skills.ts`, bodies in
`starter-bodies/`, installed by `starter-skill-installer.ts` into
`Home / Skills / <Title>` and registered as personal `commands` rows. Edits to
the registry never reach an existing install — it is a seed, not a live source.

| Skill | Encodes |
|---|---|
| `plan` | context-gathering before proposing, plan as a DOCUMENT (goal/approach/steps/open questions), `Plans` folder in a working drive vs Home when driveless, `set_plan` binding + re-read discipline, handoff to `task-management`, the read-only-mode limitation |

Idempotence rides `users.starterSkillsInstalledAt`, deliberately not "does a
command with this trigger exist?" — only a stamp both prevents resurrecting a
starter the user deleted and lets the backfill script be re-run safely. New
signups install during `provisionHomeDriveIfNeeded` (both drive-creation
branches, in the same transaction); existing users are covered by the one-shot
`scripts/backfill-starter-skills.ts`, so the auth hot path is untouched.

The Plan starter uses `show_page` when the current chat offers it.
Migration 0403 refreshes untouched pages installed from the original body.
It checks installer provenance, both page revisions, and the full content
hash before updating the page. Edited or deleted starters keep the user's choice.

Note the prompt-budget consequence: a starter is scope `user`, so it rides the
VOLATILE `AVAILABLE COMMANDS` block rather than the cache-stable `SKILLS:`
block. Two limits apply, both enforced by
`packages/lib/src/commands/__tests__/starter-skills.test.ts`:

- **Per description: ≤ 200 chars**, matching `COMMAND_CATALOG_FULL_CLIP` — past
  that the catalog clips the text anyway, so the extra characters are written
  for nobody.
- **In aggregate: ≤ 40% of `COMMAND_CATALOG_CHAR_BUDGET`** (2,000). This is the
  limit that actually bites as more starters land; exceed it and the whole list,
  including the commands the *user* wrote, degrades to shorter clips and then to
  names only.

The per-description cap cannot catch crowding on its own, which is why the
aggregate guard exists alongside it.

## Plan binding (`conversations.planPageId`)

The one piece of per-conversation skill state that is persisted. `set_plan` /
`clear_plan` (`apps/web/src/lib/ai/tools/plan-tools.ts`) bind a DOCUMENT page to
the thread; `plan-binding.ts` renders an `ACTIVE PLAN:` section into the
**cache-stable** system prompt, and `PlanChip` shows it in both chat headers.

Why stable rather than volatile: compaction is lossy. The summary at
`ModelMessages[0]` only approximately remembers a plan, while a re-read of the
page is exact — so a pointer carried in the message stream is summarized away
precisely when it is most needed (the same reason `TasksDropdown`'s
message-derived task binding empties on truncation). The system prompt is never
compacted. That placement is only sound because the value changes on explicit
tool call and never on navigation: one prefix invalidation per plan change, the
same trade Agent Memory makes.

`set_plan`/`clear_plan` are deliberately **not** in `WRITE_TOOLS` — they mutate
conversation metadata, not user content, and binding an existing plan doc is a
legitimate read-only-mode action. Writability mirrors the turn's own gate —
owner **or** `isShared`, then an explicit history-delete refusal, as in
`authorizePageConversation` — so a collaborator the pipeline lets post to a
shared conversation can bind a plan there.

Known limits, recorded so they aren't rediscovered as bugs:

- **Surface coverage.** The `ACTIVE PLAN:` section renders in the page-chat and
  Global Assistant turn pipelines only. `set_plan` ships in the shared `pageSpaceTools`
  set, so on `/api/v1/chat/completions`, the page-agents messages route and
  workflow runs the binding persists (and reaches the UI and later chat turns)
  but is not echoed into that surface's own prompt — the same
  callable-but-unadvertised position `load_skill` already occupies.
- **Actor vs principal.** `set_plan` authorizes with `canActorViewPage`
  (agent-aware); the render-time re-check uses `canPrincipalViewPage`, which does
  not consider the acting page-agent. An agent removed from a drive after binding
  keeps seeing the title. Closing this needs one actor abstraction shared by the
  prompt and tool layers.
- **Invalidation budget.** The section changes on `set_plan`/`clear_plan`, on a
  rename of the bound page, and on a visibility change — never on navigation,
  which is the property the cache-stable placement actually rests on.

## Surfaces

Wired: page chat route, Global Assistant (whose bespoke drifted instruction
block was replaced by the shared `buildGlobalAssistantInstructions`).
`load_skill` is callable-but-unadvertised anywhere else that composes
`pageSpaceTools` (consult, headless machine sessions, workflows, v1
completions) — adding their catalogs is additive follow-up.

## Growth path (documented, not built)

- **Search-backed deferral** (> ~100 catalog entries, per cross-industry
  data: metadata-stub catalogs hold to low hundreds; beyond that move the
  long tail behind `tool_search` only and keep a hot set listed).
- **Construction governance**: agents can already author commands
  (`create_command`); agent-authored skills going live should get a
  proposal → human-approve staging step (OpenClaw Skill Workshop / Hermes
  write-approval precedent) before any autonomous authoring loop.
- **Telemetry-driven ordering**: `load_skill` invocations are logged per
  skill (`skill-tools.ts`); use counts to order catalog degradation
  (least-loaded lose descriptions first) and to justify or retire packs.
- **Eval harness**: per-skill should-trigger / should-not-trigger prompt
  sets with hit-rate measurement, and with-vs-without-skill A/B checks that
  output follows conventions (canvas link shapes, verbatim form embeds).

## Invariants (hold these in review)

1. The system prompt stays byte-identical across turns; every dynamic
   injection is an append (volatile block or tool result), never a splice.
2. USER-AUTHORED command descriptions rendered into any prompt pass
   `clipDescription` — the sanitization is a security property. (Built-in
   skill descriptions are code-shipped and render raw by design.) This
   extends to the bound plan's PAGE TITLE in the `ACTIVE PLAN:` section:
   titles are user-authored and land in the system prompt, so an unsanitized
   one could forge a prompt section.
3. The chip path and `load_skill` resolve through the same permission
   functions; a load the picker wouldn't offer must be indistinguishable
   from not_found.
4. Catalog output is deterministic: same inputs → identical bytes.
