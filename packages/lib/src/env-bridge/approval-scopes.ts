/**
 * How long an owner's approval is remembered: the one list the machine's
 * approval core (`decide-approval.ts`), the click route and both apps'
 * approval cards share. Its own module so the cards' wire contract
 * (`approval-wire.ts`) can read it without bundling the approval core into
 * the browser.
 */
export const APPROVAL_SCOPES = ['once', 'chat', 'session', '30d', 'until_revoked'] as const;
export type ApprovalScope = (typeof APPROVAL_SCOPES)[number];
