# IMG-20.1 source-to-port inventory

Base: `master` at `0b508a34550e03a16104d50cef0e68789239e6fb`.
Task: https://pagespace.ai/dashboard/omziyxp4skckh7ixi2sxzhuk/t2xqwgo8lvaiy7tw64mmzm6l
Prompt: https://pagespace.ai/dashboard/omziyxp4skckh7ixi2sxzhuk/ovvk8mlw8kex4uz9qgvypmnl
Delivery log: https://pagespace.ai/dashboard/omziyxp4skckh7ixi2sxzhuk/jhc9sinhlno4l9b99re1ijk4

Classic paths below are relative to `apps/web/src`. The retained copy is under
`apps/web/src/imago/retained` at the same relative path. The machine-readable closure,
including roots and source commit, is `reuse-source-manifest.json`. The copy script
preserves maintained adapter edits and inventories imports; it does not mount the
classic dashboard. Current master remains the PR target.

Copies are being folded back into their originals (IMX-3). A copy that matched its original, and
whose imports all did too, is gone: Imago imports the original through `@/`. The table below still
names each feature's classic path, whether or not a copy of it remains. Classic's own components were
deleted once nothing loaded them (IMX-4.3), so for most rows the copy is now the only version. `bun run styles:retained`
follows Imago's imports and scans every original it reaches, so a folded component keeps its
classes in the scoped stylesheet.

| Feature | Existing source reused | Native Imago entry / boundary |
| --- | --- | --- |
| Document + toolbar + source mode | `components/layout/middle-content/page-views/document`, `components/editors` | `/:drive/files/:page`; permission-filtered `PageObject`, retained document editing-session/SWR guards |
| Code + Monaco | `components/layout/middle-content/page-views/code` | Same object dispatcher; workers copied with the Imago asset prefix |
| Sheet cells, formula, formats, rules, tabs | `components/layout/middle-content/page-views/sheet` | Same dispatcher; original sheet hooks/API writes |
| Canvas preview + editor/settings | `components/layout/middle-content/page-views/canvas`, `components/canvas` | Same dispatcher; original sandbox/rendering; editing fails closed while permissions load |
| File specialized viewers | `components/layout/middle-content/page-views/file` | Same dispatcher; original PDF/image/media/text viewers; PDF worker copied locally |
| Channel send/edit/quote/thread/reactions/files | `components/layout/middle-content/page-views/channel`, `components/messages`, `components/shared/MessageHoverToolbar` | `/:drive/messages/:page` and typed files dispatch |
| DM destinations and conversations | `app/dashboard/dms` | `/dm/new`, `/dm/:conversation`; source conversation controls within retained surfaces |
| Task statuses, workflows and agent triggers (dialogs only) | `page-views/task-list/StatusConfigManager`, `TaskListWorkflowsDialog`, `TaskAgentTriggersDialog` | Opened from the native list strip and task detail. The list itself (Focus, Tree, Board, Roadmap) and the task detail are native Imago (`ui/tasks`), on `/:drive/tasks/:list` and the typed files dispatch |
| Workflows | `app/dashboard/[driveId]/workflows`, `components/workflows` | `/:drive/workflows`, rail overflow |
| Creation and uploads | `components/create/QuickCreatePalette`, `components/layout/left-sidebar/PageTree`, `hooks/useFileDrop`, `lib/upload` | Files New page; Messages/Tasks Create page; palette all classic page types and uploads |
| Tree operations and contextual lifecycle | `components/layout/left-sidebar/PageTree`, `components/layout/middle-content/content-header` | Files tree and object header; original move/copy/rename/trash/publish actions |
| Sharing and permissions | `components/layout/middle-content/content-header/page-settings` | Object header dialogs; existing centralized permission APIs |
| History / rollback | `components/layout/right-sidebar/ai-assistant/SidebarActivityTab`, `components/activity` | Object History dialog; drive/user Activity routes |
| Rich chat input, attachments, queue and recovery | `components/agents/chat/SessionChat`, `components/ai/chat/input`, `lib/ai/shared`, streaming stores | Single `ChatPane` content host; shared draft and streaming bridge; original parts/transport |
| Rich results, questions and approvals | `components/ai/shared/chat/MessageRenderer`, `tool-calls`, `ask-user` | Original result registry and interactive answer/approval handlers inside the single host |
| Page presentation and cross-drive references | `hooks/usePageNavigation`, `lib/ai/shared/presentation-actions` | Preview cards read under the viewer’s access. App tabs use the target’s drive. Only Console grid turns can place and focus a pane. |
| Agent page configuration | `components/ai/page-agents/PageAgentSettingsTab` | AI_CHAT object configuration + Chat action; save only after editable permission. The Skills section (`AgentSkillsCard`, IMX-3.17) is a new copy, recorded here as an exception to "no new retained copies": it differs from the original only in its icon, since lint bans sparkles in Imago, and folds back with this form in phase 3 |
| Agent sessions/environments/terminals | `components/agents/AgentsSurface` | `/:drive/agents` (on Home, every drive's sessions); source PaneChat becomes a selector for the one shell chat. **Imago's copy is ahead of the original (IMX-4.6):** `AgentsPastConversationsList` is rewritten for the Console's pane, with `claim-past-conversation` and `open-without-session` split out; `AgentsListHeader` and `EmptyState` are gone. Phase 3's fold-back keeps Imago's version |
| Account and integrations | `app/settings`, `app/dashboard/connections`, `components/settings` | `/account/*`; original on-prem/billing/native gates preserved; Storage redirects to unified Usage |
| Drive configuration and roster | `app/dashboard/[driveId]/settings`, `members`, `components/settings/RoleEditor` | `/:drive/settings/*`, `/:drive/members/*`. Join requests (`components/members/DriveJoinRequests`, IMX-3.18) are ahead of the original on purpose: it opens only where Imago is not served (`IMAGO_ENABLED=false`) and stays as it is until phase 4 deletes classic. Keep Imago's copy when phase 3 folds the copies back |
| Calendar, activity and trash | Original drive/user routes and corresponding components | Native rail overflow, Home's every-drive Calendar and Activity, and `/account/trash` |

## Maintained adapters

- Navigation reversibly maps classic path grammar to Imago. Query strings/fragments
  remain intact. The `/p/:page` resolver reads the permission-filtered page before
  selecting its actual drive. All new stage routes retain the server auth gate.
- Retained sockets obtain the existing Imago browser connection. The root remains
  its owner. The classic dashboard and GlobalChatProvider are not mounted.
- One RetainedChat selects either a page agent or an agent-session assistant.
  Agents workspace panes select this host instead of rendering additional chats.
  SessionChat's unsent text lives in the shell store across native navigation.
- Retained surfaces and Radix portal containers use scoped compatibility CSS.
  Shell token rules remain enforced; the compatibility source is explicitly
  scanned and scoped. Styles are generated from classic CSS, including TipTap
  and typography, rather than approximating copied classes.
- UI-only API declarations and tool names are generated from classic source;
  server executors are excluded from the copied closure. The model context-window
  table was moved to a pure shared module with its original exports preserved.
- Copied document/code/canvas and agent settings fail closed until edit permission
  is resolved. Original API authority checks continue to apply to every write.

- `DriveEnvAppPane` and `useAppLogs` were copied for IMX-4.3 so a hosted app can be
  managed from Imago's environment rows. They differ from the originals only in
  imports (Imago's realtime connection, billing visibility and Stripe config) and
  rem text sizes. The originals were deleted with classic.

## Approval card parity (LEN-40)

The local-environment approval card (`components/ai/shared/chat/env-approval/EnvApprovalCard.tsx`)
now exists only in Imago: classic's card and its test were removed with the other unused classic
components (IMX-4.3). Its wire contract is not copied. The tool name, schemas, scopes, output bounds,
click response and route messages live once in `@pagespace/lib/env-bridge/approval-wire`, which the card
imports directly. The server's `lib/ai/tools/env-approval-tools.ts` re-exports it beside the `tool()`
binding, and its test fails if it declares a schema of its own.

## Files kept in two versions

Every other file that had an original beside it now has one version. These two differ on purpose:

- `components/ui/sonner.tsx`: the pages outside Imago (sign-in, invitations, shares) draw toasts in
  their own theme and shape; Imago's are its dark pill, on its own theme provider.
- `test/setup.ts`: each test suite's setup replaces the router its own code calls.
