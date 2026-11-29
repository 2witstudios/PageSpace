import { cn } from '@/retained/lib/utils';

/**
 * A user message's bubble: right-aligned and as wide as its words, up to 85% of the thread. The
 * viewer's own is primary; someone else's (a collaborator, or an agent writing as a user) is
 * neutral. While it is edited it opens to its full width so the editor has room. On a phone the
 * viewer's own is a raised card instead of the primary tint.
 */
export const userBubbleClass = ({ own, editing }: { readonly own: boolean; readonly editing: boolean }): string =>
  cn(
    'ml-auto min-w-0 max-w-[85%] rounded-2xl px-3 py-2 text-chat',
    editing ? 'w-full' : 'w-fit',
    own ? 'bg-primary-soft' : 'border border-hairline bg-surface-sunken',
    // Imago on a phone: the viewer's own bubble is a raised card on the warm ground, its tail
    // corner tucked toward the composer.
    own && 'phone:rounded-[20px] phone:rounded-br-md phone:bg-card phone:px-3.5 phone:py-2.5 phone:shadow-[var(--phone-lift)]',
  );

/** The bubble's words: the chat size, snug line-height and block margins (see `.chat-bubble-prose`). */
export const userBubbleProseClass =
  'chat-bubble-prose prose prose-chat dark:prose-invert min-w-0 max-w-full break-words text-gray-900 dark:text-gray-100';

/** Someone else's name over their bubble: small, muted, right-aligned. */
export const senderNameClass = 'mb-0.5 flex max-w-[85%] items-center justify-end gap-1.5 self-end text-2xs text-muted-foreground';

/**
 * A message that has a menu: focusable (Shift+F10 or the Menu key opens it), and on touch the
 * long-press opens the menu rather than iOS's callout or a text selection (Copy covers that).
 * Links and images inside keep the callout: their long-press is the browser's, as their
 * right-click is.
 */
export const menuTargetClass =
  'outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1 focus-visible:ring-offset-background [-webkit-touch-callout:none] [&_:is(a,img)]:[-webkit-touch-callout:default] pointer-coarse:select-none';
