import { isV3AuthEnabled } from '@/lib/imago/v3-auth-enabled';

/**
 * v3 utility strings for the signed-out and edge pages. Only applied inside the
 * Imago-enabled branch (see `isV3AuthEnabled`); the classic markup keeps its own classes.
 *
 * Colours are theme tokens only, never literals: a literal keeps its light value while the
 * tokens beside it turn dark, which once shipped black buttons with black labels (IMX-1.11).
 */
export const V3_HEADING =
  'm-0 text-[28px] font-bold leading-[1.15] tracking-[-0.02em] text-foreground';

export const V3_BODY = 'mt-2 text-sm leading-[1.55] text-muted-foreground';

export const V3_STATUS_TEXT = 'mt-6 text-sm leading-[1.55] text-muted-foreground';

/** Small print without a margin of its own, for callers that place it themselves. */
export const V3_FINE_PRINT_BASE = 'text-xs leading-[1.55] text-muted-foreground';

export const V3_FINE_PRINT = `mt-3 ${V3_FINE_PRINT_BASE}`;

export const V3_MONO = 'font-mono text-[12.5px] text-muted-foreground';

export const V3_STRONG = 'font-semibold text-foreground';

export const V3_ACCENT = 'text-primary';

export const V3_LINK = 'font-medium text-primary underline underline-offset-2 hover:text-primary/80';

const ICON_BOX = 'mb-5 grid size-11 shrink-0 place-items-center rounded-xl';

export const V3_ICON_BOX = `${ICON_BOX} bg-primary-soft text-primary`;

export const V3_ICON_BOX_NEUTRAL = `${ICON_BOX} bg-muted text-muted-foreground`;

export const V3_ICON_BOX_DANGER = `${ICON_BOX} bg-destructive/10 text-destructive`;

export const V3_ICON_BOX_SUCCESS = `${ICON_BOX} bg-success/15 text-success`;

export const V3_ERROR_TEXT = 'mt-3 text-sm text-destructive';

const BUTTON =
  'flex h-10 w-full items-center justify-center gap-2 rounded-[10px] px-4 text-sm font-medium no-underline outline-none transition-colors focus-visible:ring-[3px] focus-visible:ring-ring/50 disabled:opacity-50';

export const V3_PRIMARY_BUTTON = `${BUTTON} bg-primary text-primary-foreground hover:bg-primary/90`;

export const V3_SECONDARY_BUTTON = `${BUTTON} border border-border bg-background text-foreground hover:bg-accent`;

/** The quiet text button under a page's main actions ("Or use a magic link", "Skip for now"). */
export const V3_QUIET_BUTTON =
  'flex h-9 w-full items-center justify-center gap-2 rounded-[10px] text-[13px] text-muted-foreground transition-colors hover:text-foreground';

export const V3_SPINNER =
  'size-5 animate-spin rounded-full border-2 border-primary border-t-transparent';

/**
 * Sizing for the shared shadcn Button and Input on these pages, so every control matches
 * V3_PRIMARY_BUTTON and V3_SECONDARY_BUTTON; colour comes from the component's own variant.
 * Empty in classic, whose controls are unchanged.
 */
export function authControlClass(): string {
  return isV3AuthEnabled() ? 'h-10 rounded-[10px] shadow-none [&_svg]:mr-0' : '';
}
