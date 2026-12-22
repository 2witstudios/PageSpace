import { isTextGroupPart, type GroupedPart } from './message-types';

/**
 * What a chat message's right-click (long-press on touch) menu offers. Pure, so the renderers and
 * their tests share one rule.
 */

export type MessageMenuItem = 'copy' | 'edit' | 'retry' | 'undo' | 'delete';

export type MessageCapabilities = {
  readonly canEdit: boolean;
  readonly canRetry: boolean;
  readonly canUndo: boolean;
  readonly canDelete: boolean;
};

/**
 * The menu's items, in order. Copy is always there, for every viewer: the menu replaces the
 * browser's own. Edit is offered on a reply as on the viewer's words, as the old buttons did. A
 * read-only viewer gets Copy alone (with the time above it).
 */
export const messageMenuItems = ({ canEdit, canRetry, canUndo, canDelete }: MessageCapabilities): readonly MessageMenuItem[] =>
  [
    'copy',
    ...(canEdit ? (['edit'] as const) : []),
    ...(canRetry ? (['retry'] as const) : []),
    ...(canUndo ? (['undo'] as const) : []),
    ...(canDelete ? (['delete'] as const) : []),
  ];

/**
 * A message's whole text, for Copy with nothing selected: every text part, in order. A reply's
 * text can sit in several runs around its tool calls; each run is a paragraph of its own.
 */
export const wholeMessageText = (groups: readonly GroupedPart[]): string =>
  groups
    .filter(isTextGroupPart)
    .map((group) => group.parts.map((part) => part.text).join(''))
    .filter((text) => text.trim() !== '')
    .join('\n\n');

/** Copy takes what the viewer selected inside this message, or else the whole message. */
export const copyTextFor = ({ selected, inside, whole }: { readonly selected: string; readonly inside: boolean; readonly whole: string }): string =>
  inside && selected.trim() !== '' ? selected : whole;

/** The menu's muted heading: "3:07 PM", plus "· edited". */
export const messageTimeLabel = (createdAt: Date, edited: boolean): string => {
  const time = new Date(createdAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  return edited ? `${time} · edited` : time;
};
