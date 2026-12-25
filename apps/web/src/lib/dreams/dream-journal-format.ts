/**
 * The `Dreams/<YYYY-MM-DD>` journal page a dream writes (SLP-3.4). Pure.
 */

import type { AgentDreamFollowUp } from '@pagespace/db/schema/agent-dreams';

export { DREAMS_FOLDER_TITLE } from '@pagespace/lib/agents/builtin-agents';

export interface JournalEntryInput {
  /** The owner's local date, YYYY-MM-DD: also the page title. */
  localDate: string;
  /** The owner's local time the dream ran, HH:MM. */
  localTime: string;
  timeZone: string;
  conversationCount: number;
  activityCount: number;
  whatHappened: readonly string[];
  patterns: readonly string[];
  openThreads: readonly string[];
  followUps: readonly AgentDreamFollowUp[];
  /** One line about what the dream did to Agent Memory. */
  memoryNote: string;
  /** One line about the follow-ups' check-ins, when they were scheduled (SLP-3.5). */
  followUpNote?: string;
}

function section(title: string, lines: readonly string[], empty: string): string {
  return [`## ${title}`, '', ...(lines.length > 0 ? lines.map((line) => `- ${line}`) : [`_${empty}_`])].join('\n');
}

/** One dream's entry, markdown. A second dream on the same local date is appended below the first. */
export function renderJournalEntry(input: JournalEntryInput): string {
  const reviewed = `${input.conversationCount} conversation${input.conversationCount === 1 ? '' : 's'} and ` +
    `${input.activityCount} workspace change${input.activityCount === 1 ? '' : 's'}`;
  return [
    `# Dream — ${input.localDate}, ${input.localTime}`,
    '',
    `_Reviewed ${reviewed} (${input.timeZone})._`,
    '',
    section('What happened', input.whatHappened, 'Nothing new to report.'),
    '',
    section('Patterns noticed', input.patterns, 'No patterns stood out.'),
    '',
    section('Open threads', input.openThreads, 'No open threads.'),
    '',
    section(
      'Follow-ups',
      input.followUps.map((followUp) => `**${followUp.topic}** — ${followUp.reason}`),
      'Nothing needs a check-in.',
    ),
    ...(input.followUps.length > 0 && input.followUpNote ? ['', `_${input.followUpNote}_`] : []),
    '',
    '## Agent Memory',
    '',
    input.memoryNote,
  ].join('\n');
}

/** The page body after adding `entry` to `existing` (empty for a new page). */
export function appendJournalEntry(existing: string, entry: string): string {
  const trimmed = existing.trim();
  return trimmed ? `${trimmed}\n\n---\n\n${entry}` : entry;
}
