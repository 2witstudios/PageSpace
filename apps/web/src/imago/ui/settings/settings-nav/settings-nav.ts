import type { BillingChannel } from '@/lib/billing/billing-visibility';

/** One row of a settings nav pane (SPEC v3 "Settings navs (fixed order)"). */
export type NavItem = { readonly label: string; readonly href: string };
export type NavGroup = { readonly label: string; readonly items: readonly NavItem[] };

/** What the build and the viewer allow (classic's settings-visibility rules, plus the v3 gates). */
export type NavContext = {
  /** The desktop app: Local MCP. */
  readonly isDesktop: boolean;
  /**
   * Which store may sell here (useBillingVisibility): Plan wherever one may (Stripe, or In-App
   * Purchase in the iOS app with StoreKit), Billing only on Stripe. 'none' on billing-disabled
   * deployments and iOS binaries without StoreKit (App Store guideline 3.1.1).
   */
  readonly billingChannel: BillingChannel;
  readonly isNative: boolean;
  /** isOnPrem(): no external integrations (Integrations, Google Calendar). */
  readonly onPrem: boolean;
  /** Organizations are shown only for a viewer with memberships. */
  readonly hasOrganizations: boolean;
  /** The viewer is a person and this deployment lets AI agents hold accounts (useCanClaimAgents). */
  readonly canClaimAgents: boolean;
  /** A platform admin (users.role): the Admin Console, a separate app. */
  readonly isPlatformAdmin: boolean;
};

/** The admin app's address (apps/admin), as classic's settings page links it. */
export const ADMIN_CONSOLE_URL = process.env.NEXT_PUBLIC_ADMIN_APP_URL || 'http://localhost:3005';

/** A row that leaves Imago opens beside it, as in classic; the iOS app hands such links to the browser. */
export const externalLinkProps = (href: string): { readonly target?: '_blank'; readonly rel?: string } =>
  /^https?:/.test(href) ? { target: '_blank', rel: 'noopener noreferrer' } : {};

type Gated = NavItem & { readonly when?: (ctx: NavContext) => boolean };

const keep = (items: readonly Gated[], ctx: NavContext): readonly NavItem[] =>
  items.filter((item) => item.when?.(ctx) ?? true).map(({ label, href }) => ({ label, href }));

const organizations = (ctx: NavContext) => ctx.hasOrganizations;
const integrations = (ctx: NavContext) => !ctx.onPrem;
const plan = (ctx: NavContext) => ctx.billingChannel !== 'none';
const stripeBilling = (ctx: NavContext) => ctx.billingChannel === 'stripe';

/** Who the viewer is in this drive: owners and admins manage it; the owner alone may delete it, and never a Home drive. */
export type DriveAccess = { readonly role: 'OWNER' | 'ADMIN' | 'MEMBER'; readonly home: boolean };

const ADMIN_ONLY = new Set(['General', 'Members & roles', 'Integrations', 'Context', 'Backups', 'Domains']);

/**
 * Drive settings: Overview, General, Members & roles, Wallet, Integrations, Environments, Commands, Context, Backups, Domains, Danger zone.
 * Classic's gating: a plain member sees Overview, Wallet, Environments (their own computer's row) and Commands; Danger zone is the owner's, and a Home drive has none.
 * With the access unknown (drives still loading), every row the build allows is shown and each route still refuses.
 */
export const driveSettingsNav = (driveId: string, ctx: NavContext, access?: DriveAccess): readonly NavItem[] => {
  const base = `/${encodeURIComponent(driveId)}/settings`;
  const admin = access === undefined || access.role !== 'MEMBER';
  const owner = access === undefined || (access.role === 'OWNER' && !access.home);
  return keep(
    [
      { label: 'Overview', href: `${base}/overview` },
      { label: 'General', href: `${base}/general` },
      { label: 'Members & roles', href: `${base}/roles` },
      { label: 'Wallet', href: `${base}/wallet` },
      { label: 'Integrations', href: `${base}/integrations`, when: integrations },
      { label: 'Environments', href: `${base}/environments` },
      { label: 'Commands', href: `${base}/commands` },
      { label: 'Context', href: `${base}/context` },
      { label: 'Backups', href: `${base}/backups` },
      { label: 'Domains', href: `${base}/domains` },
      { label: 'Danger zone', href: `${base}/danger`, when: () => owner },
    ],
    ctx,
  ).filter((item) => admin || !ADMIN_ONLY.has(item.label));
};

/** The account's grouped nav: You · AI · Plan & data · Connections · Other, in the SPEC's order. */
export const accountNav = (ctx: NavContext): readonly NavGroup[] =>
  [
    {
      label: 'You',
      items: keep(
        [
          { label: 'Overview', href: '/account/overview' },
          { label: 'Profile', href: '/account/profile' },
          { label: 'Display', href: '/account/display' },
          { label: 'Personalization', href: '/account/personalization' },
          { label: 'Notifications', href: '/account/notifications' },
          { label: 'Hotkeys', href: '/account/hotkeys' },
          { label: 'Privacy', href: '/account/privacy', when: (c: NavContext) => !c.isNative },
        ],
        ctx,
      ),
    },
    {
      label: 'AI',
      items: keep(
        [
          { label: 'Agent accounts', href: '/account/agent-accounts' },
          { label: 'Claimed agents', href: '/account/claimed-agents', when: (c: NavContext) => c.canClaimAgents },
          { label: 'Commands', href: '/account/commands' },
        ],
        ctx,
      ),
    },
    {
      label: 'Plan & data',
      items: keep(
        [
          { label: 'Plan', href: '/account/plan', when: plan },
          { label: 'Billing', href: '/account/billing', when: stripeBilling },
          { label: 'Usage', href: '/account/usage' },
          { label: 'Wallets', href: '/account/wallets' },
          { label: 'Storage', href: '/account/storage' },
          { label: 'Drives', href: '/account/drives' },
          { label: 'Organizations', href: '/account/organizations', when: organizations },
          { label: 'Create organization', href: '/account/organizations?createOrg=1', when: (c) => !c.hasOrganizations && !c.isNative },
          { label: 'Backups', href: '/account/backups' },
          { label: 'Trash', href: '/account/trash' },
        ],
        ctx,
      ),
    },
    {
      label: 'Connections',
      items: keep(
        [
          { label: 'Connections', href: '/account/connections' },
          { label: 'Integrations', href: '/account/integrations', when: integrations },
          { label: 'Google Calendar', href: '/account/integrations/google-calendar', when: integrations },
          { label: 'MCP', href: '/account/mcp' },
          { label: 'Local MCP', href: '/account/local-mcp', when: (c) => c.isDesktop },
          { label: 'Local environments', href: '/account/local-envs' },
        ],
        ctx,
      ),
    },
    {
      label: 'Other',
      items: keep(
        [
          { label: 'Legal', href: '/account/legal' },
          { label: 'Admin Console', href: ADMIN_CONSOLE_URL, when: (c) => c.isPlatformAdmin },
        ],
        ctx,
      ),
    },
  ].filter((group) => group.items.length > 0);

/**
 * The row the path belongs to: the longest href that is the path or its ancestor. Every row is
 * a screen under the nav (Overview too), so the nav's own address marks none.
 */
export const activeNavHref = (items: readonly NavItem[], pathname: string): string | null => {
  const matches = items.filter((item) => pathname === item.href || pathname.startsWith(`${item.href}/`));
  return matches.sort((a, b) => b.href.length - a.href.length)[0]?.href ?? null;
};
