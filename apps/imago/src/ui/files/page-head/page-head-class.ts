/** The page head: 48px, like every column head (SPEC v3.3); the 52px phone head on a phone. */
export const pageHeadClass =
  'flex h-pane-header flex-none items-center gap-1 border-b border-hairline pr-2 pl-4 text-sm phone:h-phone-head phone:border-b-0 phone:pr-1 phone:pl-4 phone:text-base';

export const crumbsClass = 'm-0 flex min-w-0 flex-1 list-none items-center gap-1 overflow-hidden p-0 whitespace-nowrap';

export const crumbClass = (current: boolean): string =>
  current ? 'min-w-0 truncate font-semibold text-ink' : 'flex-none text-ink-muted';

/** A parent crumb is a link to its page: muted like the text it was, underlined when reached for. */
export const crumbLinkClass =
  'flex-none rounded-sm text-ink-muted no-underline hover:text-ink hover:underline focus-visible:text-ink';

export const crumbSeparatorClass = 'flex-none text-ink-faint';
