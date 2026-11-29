/**
 * What a chat message's right-click (long-press on touch) menu offers. Pure, so the renderers and
 * their tests share one rule.
 */

export type MessageMenuItem = 'copy' | 'edit' | 'retry' | 'undo' | 'delete';

export type MessageCapabilities = {
  readonly role: 'user' | 'assistant' | 'system';
  readonly canEdit: boolean;
  readonly canRetry: boolean;
  readonly canUndo: boolean;
  readonly canDelete: boolean;
};

/**
 * The menu's items, in order. Copy is always there because the menu replaces the browser's own;
 * Edit is for the viewer's own words only. A message with no action at all gets no menu (an empty
 * list), so a read-only viewer keeps the browser's menu.
 */
export const messageMenuItems = ({ role, canEdit, canRetry, canUndo, canDelete }: MessageCapabilities): readonly MessageMenuItem[] => {
  if (!canEdit && !canRetry && !canUndo && !canDelete) return [];
  return [
    'copy',
    ...(canEdit && role === 'user' ? (['edit'] as const) : []),
    ...(canRetry ? (['retry'] as const) : []),
    ...(canUndo ? (['undo'] as const) : []),
    ...(canDelete ? (['delete'] as const) : []),
  ];
};

/** Copy takes what the viewer selected inside this message, or else the whole message. */
export const copyTextFor = ({ selected, inside, whole }: { readonly selected: string; readonly inside: boolean; readonly whole: string }): string =>
  inside && selected.trim() !== '' ? selected : whole;

/** The menu's muted heading: "3:07 PM", plus "· edited". */
export const messageTimeLabel = (createdAt: Date, edited: boolean): string => {
  const time = new Date(createdAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  return edited ? `${time} · edited` : time;
};
