/**
 * The run's two origins. One production build is served twice: with the runtime IMAGO_ENABLED,
 * where /dashboard redirects to Imago, and without it, where classic still answers. Classic's
 * specs run on the second until classic is deleted (IMX-4.3), which deletes it too.
 *
 * Both are the same host on different ports, and cookies ignore ports: a browser signed in on one
 * is signed in on the other.
 */
export const IMAGO_ORIGIN =
  process.env.E2E_BASE_URL ?? process.env.PLAYWRIGHT_BASE_URL ?? 'http://localhost:3000';

/** Unset, everything runs against the one server at IMAGO_ORIGIN. */
export const CLASSIC_ORIGIN = process.env.E2E_CLASSIC_BASE_URL ?? IMAGO_ORIGIN;

/**
 * The specs that still run on classic's server; every other spec starts on Imago's. A spec leaves
 * this list in the change that moves it to Imago (IMX-4.4). 43 and 44 compare both UIs and open
 * their classic browsers on CLASSIC_ORIGIN themselves, as one test in 36 does.
 */
export const CLASSIC_SPECS = [
  '01-auth-redirect.spec.ts',
  '02-dashboard.spec.ts',
  '03-page-crud.spec.ts',
  '04-editor-persistence.spec.ts',
  '05-search.spec.ts',
  '06-task-list.spec.ts',
  '07-file-uploads.spec.ts',
  '08-real-storage-upload.spec.ts',
  '09-metering-no-bypass.spec.ts',
  '10-metering-billing.spec.ts',
  '11-metering-limits.spec.ts',
  '11-task-tree.spec.ts',
  '12-token-packs.spec.ts',
  '13-metering-reconcile.spec.ts',
  '14-metering-daily-cap.spec.ts',
  '15-chat-fixture-smoke.spec.ts',
  '16-dispatch-multiplayer.spec.ts',
  '17-agent-workspace-grid.spec.ts',
  '18-sidebar-directory-live.spec.ts',
  '19-channels-badge-live.spec.ts',
  '20-agent-wakeups.spec.ts',
  '20-pane-lifecycle.spec.ts',
  '21-dev-preview.spec.ts',
  '25-home-signal-line.spec.ts',
  '30-org-membership-ui.spec.ts',
  '31-org-lapsed.spec.ts',
  '32-org-settings-pages.spec.ts',
  '33-org-spend-surfaces.spec.ts',
  '34-org-realtime-live.spec.ts',
  '38-agent-signup-browser.spec.ts',
  '39-agent-signup-api-door.spec.ts',
  '40-agent-dreams-settings.spec.ts',
  '40-agent-messages.spec.ts',
  '41-dream-check-in-notify.spec.ts',
  '46-v3-edge-flows.spec.ts',
].map((file) => `**/tests/${file}`);
