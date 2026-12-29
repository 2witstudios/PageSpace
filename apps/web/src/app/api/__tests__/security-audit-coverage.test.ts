/**
 * Security Audit Route Coverage Gate
 *
 * Ensures every API route has SecurityAuditService coverage or is
 * explicitly listed in the allowlist with a justification.
 *
 * This test prevents regressions: new routes must either add audit
 * logging or be added to AUDIT_EXEMPT_ROUTES with a reason.
 */

// @vitest-environment node
import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'fs';
import { dirname, join } from 'path';

const API_DIR = join(__dirname, '..');

/**
 * Regex matching any form of security audit call used across the codebase.
 * Covers: direct securityAudit.* calls, logAuditEvent helper, logAuthEvent
 * adapter, logSecurityEvent adapter, withAdminAuth wrapper, and the
 * `agent-workspaces/[workspaceId]` family's shared not-found/denied helpers
 * (`workspace-unavailable-response.ts`, review #2261/5) — both call
 * `auditRequest` internally, one hop removed from the route file. And the org audit outbox (AUD-1): a route that
 * publishes the org events its change staged, drains them into the chain, or builds the event its admission stages
 * inside its own transaction (a guest approval).
 */
const AUDIT_CALL_PATTERN =
  /securityAudit\.|logAuditEvent\(|logAuthEvent\(|logSecurityEvent\(|withAdminAuth[<(]|audit\(|auditRequest\(|auditSessionAccessDenial\(|workspaceNotFoundOrDenied\(|publishOrgAuditEvents\(|drainOrgAuditOutbox\(|guestDecisionAuditEvent\(/;

/**
 * Routes explicitly exempt from audit coverage.
 * Each entry: route path -> justification.
 *
 * Supports exact match and prefix wildcards (e.g., "debug/*").
 * To add a new exempt route, add it here with a clear reason.
 */
const AUDIT_EXEMPT_ROUTES = new Map<string, string>([
  // Google redirects the browser here; the route is a one-line wrapper and the handler it calls
  // (lib/agent-accounts/google-enrollment-callback.ts) audits every connected account.
  ['agent-accounts/oauth/google/callback', 'Thin wrapper: handleAgentAccountGoogleCallback audits each connect (authz.permission.granted)'],
  ['ai/global/[[...path]]', 'Addresses the app no longer has: answers 410 without reading anything or asking who calls'],
  // --- Public/unauthenticated endpoints (no user context to audit) ---
  ['health', 'Infrastructure health probe, no auth or user data'],
  ['version', 'ADR 0001 D2 public handshake endpoint, no auth or user data, constant response'],
  ['prefetch-document', 'Where next.config rewrites a document request to /imago that carries a router-prefetch header: a constant empty 404 that takes no input, reads no data and decides nothing about access. Middleware has already applied the Imago and sign-in gates to the original path, so there is no refusal here to record. next.config also sends it requests for public build files that no longer exist'],
  ['compiled-css', 'Static CSS compilation, no user context'],
  ['stripe/return', 'Public same-origin checkout handoff. It serves a fixed destination without accessing user data or changing billing state.'],
  ['contact', 'Public contact form, no authenticated user'],
  ['report', 'Public content report form: every filed report is audited as content.report.created / content.report.attached by the shared intake wiring (lib/content-safety/report-service.ts), one hop from the route; a refused or honeypotted submission files nothing'],
  ['avatar/[userId]/[filename]', 'Public asset serving, no auth required'],
  ['orgs/[orgId]/avatar/[filename]', 'ORG-1 member-only avatar image bytes: the org gate (authorizeOrgRequest) audits every refusal as authz.access.denied; a data.read row per rendered avatar would swamp the log, as for user avatars above'],
  ['wakeups', 'SLP-1 GET lists only the CALLER\'s own pending wakeups (rows filtered by their userId) and is polled by the conversation chip every 30s in every open chat: a data.read row per refresh would swamp the log, as for avatars. Refusals are not audited here but carry no data; the one mutation (DELETE wakeups/[wakeupId]) audits every cancel'],
  ['drives/[driveId]/avatar/[filename]', 'Drive avatar image bytes for whoever can reach the drive: the route audits every refusal as authz.access.denied; a data.read row per rendered drive tile would swamp the log, as for org and user avatars above'],
  ['agent/claim', 'Agent claim start (bearer door): audited in handleOwnClaimStart (lib/agent-auth/claim-start-handler.ts), the one handler both claim doors share — every refusal (closed door, rate limit, not the agent itself, unexpected body) and every start writes its own row'],
  ['agent/claim/session', 'Agent claim start (session door): audited in handleOwnClaimStart (lib/agent-auth/claim-start-handler.ts), shared with agent/claim — same rows, tagged door: session'],
  ['orgs/invitations/accept', 'ORG-3: audited in acceptOrgInviteForUser (lib/orgs/accept-org-invite.ts), the one shell this route and the sign-in/sign-up invite door share, so both write the same authz.role.assigned / authz.access.denied rows'],
  ['track', 'Analytics fire-and-forget, no data read/write'],
  ['public/forms/[token]/submit', 'Public Canvas-form submission, no authenticated user — every accepted row-append is audit-logged via applyPageMutation activity logging inside appendFormSubmission (changeGroupType: automation), not SecurityAuditService directly'],

  // --- Uploads: the shared service each route calls writes the audit row ---
  ['upload/complete', 'Every page created is audited in recordPageUpload (lib/upload/finalize-page-upload.ts), shared with large uploads'],
  ['upload/multipart/start', 'Every upload started is audited in startMultipartUpload (lib/upload/multipart-service.ts), action multipart-start'],
  ['channels/[pageId]/upload/multipart/start', 'Same as upload/multipart/start: audited in startMultipartUpload'],
  ['messages/[conversationId]/upload/multipart/start', 'Same as upload/multipart/start: audited in startMultipartUpload'],
  ['upload/multipart/finish', 'Audited in finishMultipartUpload (lib/upload/multipart-service.ts), action multipart-finish; the file it becomes is audited when it is created'],
  ['upload/multipart/cancel', 'Audited in cancelUpload (lib/upload/multipart-service.ts), action upload-cancel'],
  ['upload/multipart/parts', 'A step of the caller\'s own upload, already audited at start and at finish: a row per batch of part URLs would swamp the log'],
  ['upload/multipart/status', 'Polled every few seconds for the caller\'s own upload, whose result was audited when it was created'],

  // --- Internal system endpoints ---
  ['internal/*', 'Internal service-to-service endpoints'],
  ['cron/scheduled-backups', 'HMAC-signed internal cron job — no user session, authenticated by shared secret, executes pre-authorized backup schedules'],
  ['memory/cron', 'Internal memory cron job'],
  ['cron/dreams', 'HMAC-signed internal cron job (SLP-3.2) — no user session; each dream it runs writes its pages through the page service, so every page it creates or rewrites lands in the activity log as AI-generated automation for the agent\'s owner'],
  ['app-hosting/router', 'Published-app serving edge, called by pagespace-proxy on EVERY request to a published app (no fly-replay-cache on the metered tier, by design) — there is no user session to attribute, the caller is authenticated by the APP_ROUTER_PROXY_SECRET shared secret like the HMAC cron routes above, and one audit row per served asset would swamp the audit log with routing decisions. The security-relevant outcomes are counted at the edge instead: a refused caller answers 404 and a credit-exhausted app answers 402, both distinguishable in proxy logs.'],
  ['desktop-bridge/status', 'Desktop app connection status check'],
  ['provisioning-status/[slug]', 'Tenant provisioning status polling'],

  // --- Dev/debug endpoints ---
  // (none: `api/debug/**` went with `GET /api/debug/chat-messages`, the last
  // one, when Phase 4 PR 15 dropped the table it inspected. Re-add the
  // `debug/*` wildcard here if a debug endpoint ever comes back.)

  // --- Monitoring (read-only system metrics) ---
  ['pulse', 'Internal engagement monitoring'],
  ['pulse/cron', 'Internal pulse cron job'],
  ['pulse/generate', 'Internal pulse generation'],

  // --- OAuth initiation redirects (no user authenticated, just builds redirect URL) ---
  ['auth/apple/signin', 'OAuth initiation redirect, no user session or data access'],
  ['auth/google/signin', 'OAuth initiation redirect, no user session or data access'],

  // --- Stateless token endpoints (no user data accessed) ---
  ['auth/csrf', 'Stateless CSRF token generation, no user data'],
  ['auth/login-csrf', 'Stateless login CSRF token, no user data'],
  ['auth/mobile/navigation-session', 'Reissues a browser cookie for the same validated user session without token issuance, sign-in, or account or device mutation'],
  ['auth/google/one-tap/nonce', 'Issues the Google One Tap browser-binding nonce: sets a cookie and returns its hash. No user session, no account or data access, no credential minted. Same-origin only and IP rate limited; the sign-in it guards is audited at auth/google/one-tap. A row per sign-in-page load would swamp the audit log'],

  // --- External webhooks (no user session, verified by external party) ---
  ['stripe/webhook', 'Stripe-initiated webhook, verified by Stripe signature'],
  ['iap/apple/notifications', 'Apple-initiated App Store Server Notification, verified by its JWS signature against Apple Root CA G3'],
  ['integrations/google-calendar/webhook', 'Google-initiated webhook, no user session'],
  ['integrations/zoom/webhook', 'Zoom-initiated webhook, no user session, verified by HMAC signature'],
  ['webhooks/[token]', 'Signature-verified inbound page-webhook intake — no user session, authenticated by per-webhook HMAC secret; minting/managing the webhook is audited in the /api/pages/[pageId]/webhooks routes'],

  // --- Draft persistence (personal, ephemeral, own-user-only) ---
  ['drafts', 'User draft CRUD — ephemeral own-user data, 7-day TTL, no shared resource access'],

  // --- Agent-session history (read-only, own-data listing) ---
  ['agent-workspaces/conversations', 'GET-only listing of the requester\'s OWN conversations (ownerId rides every filter) — open to every authenticated user since the sessions surface opened up (#2326, which removed the admin gate that carried this route\'s only audit call); rows the requester can no longer see are dropped/masked by design (silent, to avoid a drive-membership oracle), so there is no denial path to audit and no shared data written'],

  // --- Direct-to-S3 attachment uploads (thin routes; audit lives in the shared
  //     orchestrator) — presign/complete emit data.write via attachment-direct.ts
  //     (auditRequest) and the resolvers emit authz.access.denied on permission /
  //     email-verification denials via attachment-route-helpers.ts; cancel is a
  //     low-risk slot release with no data write. ---
  ['channels/[pageId]/upload/presign', 'Audit emitted by attachment-direct orchestrator + channel resolver denial audit'],
  ['channels/[pageId]/upload/complete', 'Audit emitted by attachment-direct orchestrator + channel resolver denial audit'],
  ['channels/[pageId]/upload/cancel', 'Low-risk slot release, no data write; resolver still authorizes'],
  ['messages/[conversationId]/upload/presign', 'Audit emitted by attachment-direct orchestrator + DM resolver denial audit'],
  ['messages/[conversationId]/upload/complete', 'Audit emitted by attachment-direct orchestrator + DM resolver denial audit'],
  ['messages/[conversationId]/upload/cancel', 'Low-risk slot release, no data write; resolver still authorizes'],

  // --- Read receipts (low-risk, high-frequency) ---
  ['channels/[pageId]/read', 'Channel read receipt, low-risk fire-and-forget'],
  ['notifications/[id]/read', 'Notification read receipt, low-risk'],
  ['notifications/read-all', 'Bulk notification read receipt, low-risk'],
  ['credits/concurrency', 'Polled every 5s by ConcurrencyCard for as long as the usage page stays open — auditing every poll would write ~720 rows/hour per open tab into the audit table for a non-sensitive advisory count (own in-flight credit-hold count + configured tier ceiling, no spend/balance detail)'],

  // --- Model discovery (no user data, no external calls) ---
  ['ai/models', 'Public model-catalog discovery, unauthenticated, no user data or resource access'],
  ['ai/image-models', 'Public image-model discovery, unauthenticated, no user data or resource access'],
  ['ai/ollama/models', 'Local Ollama model discovery, no user data'],
  ['ai/lmstudio/models', 'Local LMStudio model discovery, no user data'],

  // --- OAuth discovery (RFC 8414, public by spec) ---
  ['well-known/auth-md', 'The /auth.md agent-registration recipe (ADR 0008 Decision 12) — public by design, the first document an agent reads before it has any identity; unauthenticated, reads no user data, writes nothing, takes no request input (built from the configured issuer only), and its only variants are the static document or a 404 when the agent door is closed. The endpoints it describes (challenge, identity, token, rotate) each audit every outcome themselves; destination of the /auth.md rewrite'],
  ['well-known/llms-txt', 'The /llms.txt discovery document (llmstxt.org) — public by design, what an AI agent reads first on a site; unauthenticated, reads no user data, writes nothing, takes no request input (built from the configured issuer and the agent-door flag only). Destination of the /llms.txt rewrite'],
  ['well-known/oauth-authorization-server', 'RFC 8414 authorization server metadata — public by spec, unauthenticated, no user data or resource access; destination of the /.well-known/oauth-authorization-server rewrite'],

  // --- Share link management routes ---
  // TODO: Add audit coverage in follow-up PR
  ['drives/[driveId]/share-links', 'Share link CRUD — invite link management, follow-up'],
  ['drives/[driveId]/share-links/[linkId]', 'Share link revoke — covered by parent drive auth, follow-up'],
  ['pages/[pageId]/share-links', 'Page share link CRUD — covered by page canShare check, follow-up'],
  ['pages/[pageId]/share-links/[linkId]', 'Page share link revoke — covered by parent page auth, follow-up'],
  ['share/[token]', 'Token info read — session-auth required; reads only publicly-shareable link metadata, no user data written, low-risk read'],

  // --- App hosting (publish surface) read-only routes ---
  ['dev-preview/capability', 'Public GET of a single boolean (DEV_PREVIEW_ENABLED + a configured apex) — no auth, no user data, constant response used only to hide the preview pane on a dark deployment; same shape as app-hosting/capability'],
  ['app-hosting/capability', 'Public GET of a single boolean (APP_HOSTING_ENABLED) — no auth, no user data, constant response used only to hide the app pane on a dark deployment'],
  ['drives/[driveId]/envs/[envId]/app/dunning', 'Read-only dedicated-tier subscription state (status/cancelAtPeriodEnd/purchasable) — no data written, covered by isPrincipalDriveMember check'],
  ['drives/[driveId]/published-apps', 'Read-only listing of a drive\'s published apps for the domain-target picker — no data written, covered by isPrincipalDriveMember check'],

  // --- Drive backup sub-routes ---
  ['drives/[driveId]/backups/schedule', 'Backup schedule GET/PATCH — owner/admin-gated settings, tier enforcement audited via isDriveOwnerOrAdmin; no sensitive data written beyond schedule config'],
  ['drives/[driveId]/backups/[backupId]', 'Read-only backup detail (pages/members/roles/files) — no data written, covered by isDriveOwnerOrAdmin check'],
  ['drives/[driveId]/backups/[backupId]/diff', 'Read-only diff preview — no data written, covered by parent backup auth'],
  ['drives/[driveId]/backups/[backupId]/download', 'Read-only JSON download — no data written, covered by getDriveBackupDetail authz'],
  ['drives/[driveId]/backups/[backupId]/export', 'Read-only ZIP download — no data written, covered by streamBackupExport authz'],
  ['drives/[driveId]/backups/[backupId]/pages', 'Read-only snapshot page tree — no data written, covered by isDriveOwnerOrAdmin check'],
  ['backups/[backupId]/pages', 'Read-only snapshot page tree (global route, settings context) — no data written, covered by isDriveOwnerOrAdmin check on backup.driveId'],

  // --- Drive sub-routes (read-only data fetches, covered by parent drive audit) ---
  // TODO: Add audit coverage in follow-up PR
  ['drives/[driveId]/access', 'Read-only access check — follow-up'],
  ['drives/[driveId]/agents', 'Agent list for drive — follow-up'],
  ['drives/[driveId]/agents/members', 'Agent member list — read-only, covered by parent drive audit, follow-up'],
  ['drives/[driveId]/apps/members', 'MCP token (app) member list — read-only, covered by parent drive audit, follow-up'],
  ['drives/[driveId]/assignees', 'Assignee list for drive — follow-up'],
  ['drives/[driveId]/history', 'Drive history view — follow-up'],
  ['drives/[driveId]/integrations', 'Integration list for drive — follow-up'],
  ['drives/[driveId]/integrations/audit', 'Integration audit log — follow-up'],
  ['onboarding/invitation', 'GET-only read of the caller\'s OWN accepted membership of a drive and who added them — a drive they are not in answers the same null as one they own, so there is no denial path to audit and nothing is written'],
  ['drives/[driveId]/members', 'Read-only after Epic 4 retired the legacy POST; writes now go through members/invite which is audited'],
  ['drives/[driveId]/pages', 'Page list for drive — follow-up'],
  ['drives/[driveId]/permissions-tree', 'Permissions tree view — follow-up'],
  ['drives/[driveId]/search/glob', 'Glob search within drive — follow-up'],
  ['drives/[driveId]/search/regex', 'Regex search within drive — follow-up'],
  ['drives/[driveId]/trash', 'Trash list for drive — follow-up'],

  // --- Page sub-routes (read-only data fetches, covered by parent page audit) ---
  // TODO: Add audit coverage in follow-up PR
  ['pages/[pageId]/agent-config', 'Page agent config — follow-up'],
  ['pages/[pageId]/ai-usage', 'AI usage stats — follow-up'],
  ['pages/[pageId]/breadcrumbs', 'Breadcrumb navigation — follow-up'],
  ['pages/[pageId]/children', 'Child page list — follow-up'],
  ['pages/[pageId]/history', 'Page history view — follow-up'],
  ['pages/[pageId]/permissions/check', 'Permission check — follow-up'],
  ['pages/[pageId]/processing-status', 'Processing status poll — follow-up'],
  ['pages/[pageId]/reprocess', 'Reprocess trigger — follow-up'],
  ['pages/[pageId]/tasks/[taskId]', 'Individual task CRUD — follow-up'],
  ['pages/[pageId]/tasks/reorder', 'Task reorder — follow-up'],
  ['pages/[pageId]/tasks/statuses', 'Task status list — follow-up'],
  ['pages/[pageId]/view', 'Page view endpoint — follow-up'],
  ['pages/move-check', 'Read-only yes/no for the move dialog, answered only to someone who may edit every page asked about; the move itself is audited'],
  ['pages/trash-check', 'Read-only yes/no for the trash confirm dialog, answered only to someone who may delete every page asked about; the trash action itself is audited'],
  ['pages/tree', 'Page tree navigation — follow-up'],

  // --- Account sub-routes (status checks) ---
  // TODO: Add audit coverage in follow-up PR
  ['account/drives-status', 'Drive status check — follow-up'],
  ['account/verification-status', 'Email verification status — follow-up'],

  // --- Monitoring with admin auth (already audited via withAdminAuth wrapper) ---
  ['monitoring/[metric]', 'Uses withAdminAuth which includes audit — verify after merge'],

]);

function collectRouteFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (entry === 'node_modules' || entry === '.next' || entry === '__tests__') continue;
    if (statSync(full).isDirectory()) {
      results.push(...collectRouteFiles(full));
    } else if (entry === 'route.ts') {
      results.push(full);
    }
  }
  return results;
}


/**
 * A route's auditable surface: its own text PLUS any sibling module in the same
 * directory that it imports and re-exports handlers from.
 *
 * A `route.ts` is a URL binding, not necessarily where the behaviour lives. When
 * a route delegates (`export { getFoo as GET } from './foo-handlers'`), the
 * audit calls are in the sibling — and a scan of `route.ts` alone reports a
 * coverage gap that does not exist. The two ways to silence that are adding a
 * meaningless `auditRequest` to the binding, or an exemption entry that would
 * then hide a REAL gap later. Following the delegation is the only reading that
 * keeps the guard honest about thin routes.
 *
 * Deliberately one level and same-directory only: enough for a route split,
 * not a general import graph that would eventually swallow the whole app and
 * pass everything.
 */
function auditableSurface(routeFile: string): string {
  const own = readFileSync(routeFile, 'utf-8');
  const dir = dirname(routeFile);
  let combined = own;
  for (const match of own.matchAll(/from\s+'\.\/([\w.-]+)'/g)) {
    const sibling = join(dir, `${match[1]}.ts`);
    try {
      combined += '\n' + readFileSync(sibling, 'utf-8');
    } catch {
      // Not a local .ts module (a directory index, a .tsx, a type-only path) —
      // nothing to add, and a missing sibling is the compiler's problem.
    }
  }
  return combined;
}

function toLogicalPath(absolutePath: string): string {
  const relative = absolutePath.replace(API_DIR + '/', '');
  return relative.replace(/\/route\.ts$/, '');
}

function isExempt(routePath: string): boolean {
  if (AUDIT_EXEMPT_ROUTES.has(routePath)) return true;

  for (const [pattern] of AUDIT_EXEMPT_ROUTES) {
    if (pattern.endsWith('/*') && routePath.startsWith(pattern.slice(0, -1))) {
      return true;
    }
  }
  return false;
}

describe('Security Audit Route Coverage', () => {
  const routeFiles = collectRouteFiles(API_DIR);
  const routes = routeFiles.map((f) => ({
    path: toLogicalPath(f),
    file: f,
  }));

  it('every API route should have security audit coverage or be explicitly exempt', () => {
    const violations: string[] = [];

    for (const route of routes) {
      if (isExempt(route.path)) continue;

      const content = auditableSurface(route.file);
      if (!AUDIT_CALL_PATTERN.test(content)) {
        violations.push(route.path);
      }
    }

    expect(violations).toEqual([]);
    if (violations.length > 0) {
      console.error(
        `\nSecurity audit coverage missing for ${violations.length} route(s):\n` +
          violations.map((v) => `  - ${v}`).join('\n') +
          '\n\nFix: Add securityAudit calls to the route handler,' +
          '\n     OR add it to AUDIT_EXEMPT_ROUTES with a justification.\n'
      );
    }
  });

  it('allowlist should not contain stale entries for routes that no longer exist', () => {
    const routePaths = new Set(routes.map((r) => r.path));
    const stale: string[] = [];

    for (const [pattern] of AUDIT_EXEMPT_ROUTES) {
      if (pattern.endsWith('/*')) {
        const prefix = pattern.slice(0, -1);
        const hasMatch = routes.some((r) => r.path.startsWith(prefix));
        if (!hasMatch) stale.push(pattern);
      } else {
        if (!routePaths.has(pattern)) stale.push(pattern);
      }
    }

    expect(stale).toEqual([]);
    if (stale.length > 0) {
      console.error(
        `\nStale AUDIT_EXEMPT_ROUTES entries (routes no longer exist):\n` +
          stale.map((s) => `  - ${s}`).join('\n') +
          '\n\nRemove these entries from the allowlist.\n'
      );
    }
  });

  it('should discover a reasonable number of routes (sanity check)', () => {
    expect(routes.length).toBeGreaterThanOrEqual(240);
  });

  /**
   * AI routes are the highest abuse surface in the app: prompt injection,
   * model abuse, and data exfiltration through agents all probe through
   * these endpoints before landing. Emitting `authz.access.denied` on the
   * auth/permission-denial paths is what lets SIEM detect the probing.
   * Success-only audit coverage is not enough for the AI subset.
   */
  const AI_ROUTES_REQUIRING_DENIAL_AUDIT: string[] = [
    // Chat subset
    'ai/abort',
    'ai/btw',
    'ai/chat',
    'ai/chat/messages',
    'ai/chat/messages/[messageId]',
    'ai/chat/messages/[messageId]/undo',
    // Settings
    'ai/settings',
    // Global assistant
    'ai/conversations/[conversationId]/usage',
    // Page agents
    'ai/page-agents/consult',
    'ai/page-agents/create',
    'ai/page-agents/multi-drive',
    'ai/page-agents/orb-colors',
    'ai/page-agents/[agentId]/config',
    'ai/page-agents/[agentId]/conversations',
    'ai/page-agents/[agentId]/conversations/[conversationId]',
    'ai/page-agents/[agentId]/conversations/[conversationId]/messages',
    'ai/page-agents/[agentId]/conversations/[conversationId]/messages/[messageId]',
  ];

  it('AI routes should audit authz.access.denied on auth/permission-failure paths', () => {
    const routeByPath = new Map(routes.map((r) => [r.path, r.file]));
    const violations: string[] = [];

    for (const routePath of AI_ROUTES_REQUIRING_DENIAL_AUDIT) {
      const file = routeByPath.get(routePath);
      if (!file) {
        violations.push(`${routePath} (route file not found)`);
        continue;
      }
      const content = auditableSurface(file);
      if (!/authz\.access\.denied/.test(content)) {
        violations.push(routePath);
      }
    }

    expect(violations).toEqual([]);
    if (violations.length > 0) {
      console.error(
        `\nAI routes missing authz.access.denied audit for ${violations.length} route(s):\n` +
          violations.map((v) => `  - ${v}`).join('\n') +
          '\n\nFix: On each early-return path representing an auth/permission' +
          '\nfailure, call auditRequest(request, { eventType: "authz.access.denied", ... })' +
          '\nbefore returning the error response so SIEM can detect probing.\n'
      );
    }
  });
});
