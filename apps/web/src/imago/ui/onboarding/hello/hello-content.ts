import type { AgentOrbColor } from '@pagespace/lib/agents/orb-color';

/**
 * The Hello screen's fixed words (the approved design, "Imago onboarding: the first
 * conversation"). Nothing here promises that Imago will write a tool: a Free account
 * may not be able to run code.
 */
export const HELLO_HEADLINE = 'I can be anything you need me to be.';
export const HELLO_PLACEHOLDER = 'I need you to be…';
export const LOOK_AROUND = 'Look around first';
export const SHOW_ME_AROUND = 'Show me around';

export const helloLine = (name: string | null): string =>
  `${name === null ? 'Hi, I’m Imago.' : `Hi ${name}, I’m Imago.`} An expert, an extra pair of hands, a whole team. Tell me who you need, and we’ll start there.`;

export const HELLO_STARTERS: readonly string[] = [
  'I need you to be the back office for my business',
  'I’m not sure yet. Help me work it out',
];

/** After "Look around first": the ordinary home, with the tour and the idea one tap away. */
export const SKIPPED_STARTERS: readonly string[] = [SHOW_ME_AROUND, 'Who can you be?'];

export const invitedHeadline = (name: string | null, invitedBy: string | null, driveName: string): string => {
  const hi = name === null ? 'Hi.' : `Hi ${name}.`;
  return invitedBy === null ? `${hi} Welcome to ${driveName}.` : `${hi} ${invitedBy} added you to ${driveName}.`;
};

/** At most this many agents are named; the rest are counted. */
const NAMED = 3;
const COUNTS = ['no', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine'];

const listed = (names: readonly string[]): string =>
  names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;

export const invitedLine = (agents: readonly string[]): string => {
  const own = 'Ask about the work, or build an agent of your own.';
  if (agents.length === 0) return `I’m Imago. ${own}`;
  const names = agents.length > NAMED ? [...agents.slice(0, NAMED), `${agents.length - NAMED} more`] : agents;
  const count = COUNTS[agents.length] ?? String(agents.length);
  return `I’m Imago. This team already has ${count} agent${agents.length === 1 ? '' : 's'}: ${listed(names)}. ${own}`;
};

export const invitedStarters = (agents: readonly string[]): readonly string[] => [
  'Catch me up on what the team is doing',
  ...(agents.length === 0 ? [] : ['What can the agents here do?']),
  SHOW_ME_AROUND,
];

export type Role = {
  readonly tab: string;
  readonly title: string;
  readonly line: string;
  /** What this role works with. Examples, drawn as chips. */
  readonly uses: readonly string[];
  /** Its orb; the team has several. */
  readonly colors: readonly AgentOrbColor[];
};

export const ROLES: readonly Role[] = [
  { tab: 'Estimator', title: 'Your estimator', line: 'I price the job, write the quote and remember what you charge.', uses: ['Your prices', 'Clients and quotes', 'Quote drafts'], colors: ['green'] },
  { tab: 'Code reviewer', title: 'Your code reviewer', line: 'I read every change before you do, against the rules you set.', uses: ['GitHub', 'Your rules', 'Review notes'], colors: ['indigo'] },
  { tab: 'Producer', title: 'Your podcast producer', line: 'I research the guest, find the best quotes and write the show notes.', uses: ['Search the web', 'Guest brief', 'Show notes'], colors: ['pink'] },
  { tab: 'Trip planner', title: 'Your trip planner', line: 'I find the places, build the days and keep to the budget.', uses: ['Search the web', 'Calendar', 'Trip budget'], colors: ['teal'] },
  { tab: 'Whole team', title: 'Your whole team', line: 'I make an agent for each job, and they hand work to each other.', uses: ['Writer', 'Researcher', 'Bookkeeper', 'Reviewer'], colors: ['green', 'indigo', 'pink', 'amber'] },
  { tab: 'Something else', title: 'Something nobody’s named yet', line: 'Describe it, however odd, and we’ll work out what it needs.', uses: ['Whatever it takes'], colors: ['amber'] },
];
