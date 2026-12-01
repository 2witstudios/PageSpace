/**
 * What a fired wakeup delivers into its conversation, as a pure function.
 *
 * Two halves with two readers:
 *  - `text` is for the MODEL. It says plainly that this turn is the agent's own
 *    scheduled wakeup (or a watch firing) and that nobody typed it, then hands
 *    back the agent's note and, for a watch, who changed what.
 *  - `dataPart` is for the TRANSCRIPT. The AI SDK drops `data-*` parts from a
 *    user message when it builds the model request, so the label data costs the
 *    model nothing, and the UI renders "Scheduled wakeup — set Mon 14:02" from
 *    it in the viewer's own timezone.
 */

import { formatOwnerLocalTime } from './wakeup-policy';
import {
  WAKEUP_DATA_PART_TYPE,
  type WakeupChangeView,
  type WakeupCreator,
  type WakeupKind,
  type WakeupTurnData,
} from './wakeup-shared';

export { WAKEUP_DATA_PART_TYPE };

export interface ComposeWakeupTurnInput {
  wakeupId: string;
  kind: WakeupKind;
  prompt: string;
  createdAt: Date;
  createdBy: WakeupCreator;
  /** The owner's timezone, for the model-facing "set at" time. */
  timezone: string | null;
  changes: WakeupChangeView[];
  overflow: number;
  targetTitles: string[];
}

export interface WakeupTurn {
  text: string;
  dataPart: { type: typeof WAKEUP_DATA_PART_TYPE; data: WakeupTurnData };
}

const PAST_TENSE: Record<string, string> = {
  create: 'created',
  update: 'updated',
  delete: 'deleted',
  trash: 'trashed',
  restore: 'restored',
  move: 'moved',
  reorder: 'reordered',
  rollback: 'rolled back',
};

/** "Ada updated \"Roadmap\" (2 times)", grouped in first-seen order. */
export function summarizeChanges(changes: WakeupChangeView[]): string[] {
  const groups = new Map<string, { change: WakeupChangeView; count: number }>();
  for (const change of changes) {
    const key = `${change.actor}\u0000${change.operation}\u0000${change.pageId ?? ''}`;
    const group = groups.get(key);
    if (group) group.count += 1;
    else groups.set(key, { change, count: 1 });
  }
  return [...groups.values()].map(({ change, count }) => {
    const verb = PAST_TENSE[change.operation] ?? change.operation;
    const target = change.title ? `"${change.title}"` : 'a page';
    return `${change.actor} ${verb} ${target}${count > 1 ? ` (${count} times)` : ''}`;
  });
}

export function composeWakeupTurn(input: ComposeWakeupTurnInput): WakeupTurn {
  const setAt = formatOwnerLocalTime(input.createdAt, input.timezone);
  const origin = input.createdBy === 'dream' ? 'during a dream (your nightly review)' : 'in this conversation';

  let text: string;
  if (input.kind === 'at') {
    text = [
      `[Scheduled wakeup] You scheduled this check-in for yourself ${origin} on ${setAt}.`,
      'Nobody typed this message: it is your own note, delivered now. Act on it, then tell the user what you did.',
      '',
      input.prompt,
    ].join('\n');
  } else {
    const lines = summarizeChanges(input.changes).map((line) => `- ${line}`);
    if (input.overflow > 0) lines.push(`- …and ${input.overflow} more changes`);
    const targets = input.targetTitles.length > 0 ? ` (${input.targetTitles.join(', ')})` : '';
    text = [
      `[Watch triggered] Something you are watching${targets} changed. You set this watch ${origin} on ${setAt}.`,
      'Nobody typed this message. The changes since your watch last fired:',
      ...lines,
      '',
      'Your instructions for this watch:',
      input.prompt,
    ].join('\n');
  }

  return {
    text,
    dataPart: {
      type: WAKEUP_DATA_PART_TYPE,
      data: {
        wakeupId: input.wakeupId,
        kind: input.kind,
        setAt: input.createdAt.toISOString(),
        createdBy: input.createdBy,
        prompt: input.prompt,
        changes: input.changes,
        overflow: input.overflow,
        targetTitles: input.targetTitles,
      },
    },
  };
}
