'use client';

import { useCallback, useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { usePathname, useRouter } from '@/imago/routing/navigation';
import { focusComposerAtEnd } from '../../chat/chat-pane/focus-composer';
import { useDriveAgents, useImagoAgents } from '../../chat/use-chat-data/use-chat-data';
import { useViewportTier } from '../../frame/viewport/use-viewport-tier';
import { ImagoOrb } from '../../metal/imago-orb/imago-orb';
import type { UiState } from '../../store/state';
import { useUiState } from '../../store/store';
import { dispatch, transactions } from '../../store/transactions';
import { useFirstConversation } from '../first-conversation/use-first-conversation';
import type { TourRun } from './tour-plugin';
import { ANCHORS, bodyFor, tourStops, type TourStop, type TourStopId } from './tour-stops';
import { renderTour } from './tour.render';
import { useAnchor, type Anchor } from './use-anchor';

const selectTour = (state: UiState) => state.resources.tour;

/** How long a stop's part may take to appear before the stop is dropped: a page opening on a slow line. */
export const ANCHOR_WAIT = 5000;

const GAP = 12;
/** Below a pane's 48px head. */
const HEAD = 56;

/** Beside what the stop is about: next to the rail, under Ask, or in Imago's column where the words are Imago's. */
const placeOf = (stop: TourStop, anchor: Anchor | null, chat: Anchor | null): CSSProperties => {
  if (stop.id === 'places' && anchor !== null) return { left: anchor.left + anchor.width + GAP, top: anchor.top + HEAD };
  if (anchor?.selector === ANCHORS.ask) return { right: GAP, top: anchor.top + anchor.height + GAP };
  if (chat !== null) return { left: chat.left + GAP, top: chat.top + HEAD, width: Math.min(chat.width - 2 * GAP, 480) };
  return { right: GAP, bottom: GAP };
};

function TourGuide({ tour, driveId, home }: { readonly tour: TourRun; readonly driveId: string; readonly home: boolean }): ReactNode {
  const phone = useViewportTier() === 'phone';
  const pathname = usePathname();
  const router = useRouter();
  const { state, finish } = useFirstConversation();
  const { agents: builtins, error: builtinsError } = useImagoAgents();
  const listed = useDriveAgents(tour.agent === undefined ? driveId : null);
  const ready = tour.agent !== undefined || ((listed.agents !== undefined || listed.error !== undefined) && (builtins !== undefined || builtinsError !== undefined));
  const agentId = tour.agent?.id
    ?? listed.agents?.find((agent) => builtins?.every((builtin) => builtin.pageId !== agent.id) === true)?.id
    ?? null;
  const [dropped, setDropped] = useState<readonly TourStopId[]>([]);
  const [at, setAt] = useState<TourStopId>('pages');
  const stops = tourStops({ phone, driveId, agentId, home }).filter((stop) => !dropped.includes(stop.id));
  const index = Math.max(0, stops.findIndex((stop) => stop.id === at));
  const stop = stops[index];
  const here = ready && stop !== undefined && pathname === stop.path;
  const anchor = useAnchor(here ? stop.anchors : []);
  const chat = useAnchor(phone ? [] : [ANCHORS.chat]);
  const card = useRef<HTMLDivElement>(null);

  const end = useCallback((finished: boolean) => {
    dispatch(transactions.endTour, finished);
    // Skipping the tour skips the rest of the first run too; following it to the end does not.
    if (!finished && state.status === 'open') finish();
    if (phone) router.push(`/${encodeURIComponent(driveId)}`);
    else focusComposerAtEnd(document.querySelector<HTMLElement>(ANCHORS.chat));
  }, [driveId, finish, phone, router, state.status]);

  const id = stop?.id;
  const path = stop?.path;
  // Once per stop: the person may wander off meanwhile, and Next brings them back.
  useEffect(() => {
    if (!ready || path === undefined) return;
    if (id === 'pages') dispatch(transactions.expandSection, 'files');
    router.push(path);
  }, [ready, id, path, router]);

  useEffect(() => {
    if (ready) card.current?.focus({ preventScroll: true });
  }, [ready, id]);

  // A stop with nothing to point at is dropped, and the tour goes on.
  const missing = here && anchor === null;
  const following = stops[index + 1]?.id ?? stops[index - 1]?.id;
  useEffect(() => {
    if (!missing || id === undefined) return;
    const timer = window.setTimeout(() => {
      if (following === undefined) return end(true);
      setDropped((current) => [...current, id]);
      setAt(following);
    }, ANCHOR_WAIT);
    return () => window.clearTimeout(timer);
  }, [missing, id, following, end]);

  if (!ready || stop === undefined) return null;
  const next = stops[index + 1];
  return renderTour({
    stop,
    body: bodyFor(stop, anchor?.selector ?? null),
    at: index + 1,
    of: stops.length,
    phone,
    anchor,
    place: phone ? undefined : placeOf(stop, anchor, chat),
    orb: <ImagoOrb size="glyph" />,
    onNext: () => (next === undefined ? end(true) : setAt(next.id)),
    onSkip: () => end(false),
    cardRef: card,
  });
}

/** The tour, mounted once by the shell. `driveId` is the open drive, where a tour without an agent happens. */
export function Tour({ driveId, homeDriveId }: { readonly driveId: string | null; readonly homeDriveId: string | null }): ReactNode {
  const tour = useUiState(selectTour);
  // The drive it started in: the tour moves the address, and must not follow itself elsewhere.
  const [started, setStarted] = useState<{ readonly run: number; readonly driveId: string | null } | null>(null);
  if (tour !== null && started?.run !== tour.run) setStarted({ run: tour.run, driveId: tour.agent?.driveId ?? driveId });
  if (tour === null || started === null || started.run !== tour.run || started.driveId === null) return null;
  return <TourGuide key={tour.run} tour={tour} driveId={started.driveId} home={started.driveId === homeDriveId} />;
}
