/**
 * The tour's four stops (the approved design): fixed words over the real screen. Each names the
 * real parts it points at, most wanted first; a stop none of whose parts is on screen is dropped.
 */
export type TourStopId = 'pages' | 'agent' | 'imago' | 'places';

export type TourStop = {
  readonly id: TourStopId;
  /** The small label on the outline. */
  readonly flag: string;
  readonly title: string;
  readonly body: string;
  /** The Imago address the stop is shown at. */
  readonly path: string;
  readonly anchors: readonly string[];
  /** The six places, listed under the last stop's words. */
  readonly places?: readonly (readonly [name: string, what: string])[];
};

export const ANCHORS = {
  list: '[data-slot="list"]',
  page: '[data-slot="object"]',
  agentSettings: '[data-tour="agent-settings"]',
  chat: '[data-slot="chat"]',
  ask: '[data-tour="ask"]',
  rail: '[data-slot="rail"]',
  openSidebar: '[data-phone-drawer-opener]',
} as const;

export const PLACES: readonly (readonly [string, string])[] = [
  ['Chat', 'Me, full screen'],
  ['Pages', 'Everything in the drive'],
  ['Messages', 'Talk to people, and to agents'],
  ['Tasks', 'Every task, from every list'],
  ['Calendar', 'Dates, and what’s coming up'],
  ['Console', 'Your agents, and what they’re doing now'],
];

const ASK = 'Press Ask at the top of a page. ';

export const tourStops = ({ phone, driveId, agentId, home }: {
  readonly phone: boolean;
  readonly driveId: string;
  /** The agent the tour opens; null when the drive has none, which leaves its stop out. */
  readonly agentId: string | null;
  /** The drive is the viewer's own Home. */
  readonly home: boolean;
}): readonly TourStop[] => {
  const files = `/${encodeURIComponent(driveId)}/files`;
  const agent = agentId === null ? null : `${files}/${encodeURIComponent(agentId)}`;
  // On a computer everything is on one screen, so the agent's page stays open throughout.
  const beside = phone ? files : (agent ?? files);
  return [
    {
      id: 'pages',
      flag: 'Pages',
      title: 'Everything is a page',
      body: `Your agents, the tools they use and the work they do all sit side by side here. Together they make a drive. ${
        home ? 'This one is Home, and it’s yours. Make more drives to share, or to keep things apart.' : 'Everyone in this drive works from the same pages.'
      }`,
      path: beside,
      anchors: [ANCHORS.list],
    },
    ...(agent === null ? [] : [{
      id: 'agent' as const,
      flag: 'The open page',
      title: 'Open an agent to change it',
      body: 'Its job, its tools and its rules are in its settings tab, in plain words. Change how it works there, or talk to it in Chat.',
      path: agent,
      // Outlined, not opened: settings are only for people who can edit the agent.
      anchors: [ANCHORS.agentSettings, ANCHORS.page],
    }]),
    {
      id: 'imago',
      flag: 'Imago',
      title: 'I help you build',
      body: 'Tell me who you need or what’s missing, and we’ll work on it together. I can only reach what you can.',
      path: beside,
      anchors: phone ? [ANCHORS.ask] : [ANCHORS.chat, ANCHORS.ask],
    },
    {
      id: 'places',
      flag: phone ? 'Sidebar' : 'Places',
      title: 'Watch them work',
      body: `${phone ? 'Open the sidebar to move between these. ' : ''}Messages, Tasks and Calendar are shared, so people and agents work from the same ones.`,
      path: beside,
      anchors: phone ? [ANCHORS.openSidebar] : [ANCHORS.rail],
      places: PLACES,
    },
  ];
};

/** The words of a stop, said for the part it found: Imago folded away is reached through Ask. */
export const bodyFor = (stop: TourStop, anchor: string | null): string => (stop.id === 'imago' && anchor === ANCHORS.ask ? `${ASK}${stop.body}` : stop.body);
