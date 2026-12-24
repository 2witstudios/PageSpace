'use client';

import type { ReactNode } from 'react';
import useSWR from 'swr';
import type { StartFailure } from '@/imago/retained-adapters/retained-chat';
import { useDriveAgents } from '../../chat/use-chat-data/use-chat-data';
import { ME, profileFrom } from '../../frame/avatar-menu/profile';
import { ImagoOrb } from '../../metal/imago-orb/imago-orb';
import { dispatch, transactions } from '../../store/transactions';
import { firstNameOf, type Invitation } from '../first-conversation/first-conversation';
import {
  HELLO_HEADLINE, HELLO_STARTERS, helloLine, invitedHeadline, invitedLine, invitedStarters, SHOW_ME_AROUND,
} from './hello-content';
import { renderHello } from './hello.render';
import { RoleShowcase } from './role-showcase';

export type HelloProps = {
  /** Whose drive this is, when somebody added the person to it. */
  readonly invitation: Invitation | null;
  readonly driveId: string | null;
  readonly driveName: string | undefined;
  /** The person has begun to write, so the showcase holds still. */
  readonly writing: boolean;
  readonly composer: ReactNode;
  readonly failed: StartFailure | null;
  readonly onRetry: () => void;
  readonly onDraft: (text: string) => void;
  readonly onLookAround: () => void;
};

/** "Show me around" is a thing to do, not a thing to ask: it starts the tour. True when `text` was that. */
export const startsTour = (text: string): boolean => {
  if (text !== SHOW_ME_AROUND) return false;
  dispatch(transactions.startTour, {});
  return true;
};

export function Hello({ invitation, driveId, driveName, writing, composer, failed, onRetry, onDraft, onLookAround }: HelloProps): ReactNode {
  const { data } = useSWR<unknown>(ME);
  const name = firstNameOf(profileFrom(data).name);
  // The drive's agents the person can open, as the server lists them for them.
  const { agents } = useDriveAgents(invitation === null ? null : driveId);
  const agentNames = (agents ?? []).map((agent) => agent.title);
  const shared = { composer, failed, onRetry, onLookAround, onStarter: (text: string) => { if (!startsTour(text)) onDraft(text); } };
  return invitation === null
    ? renderHello({ ...shared, headline: HELLO_HEADLINE, line: helloLine(name), starters: HELLO_STARTERS, orb: null, showcase: <RoleShowcase paused={writing} /> })
    : renderHello({
        ...shared,
        headline: invitedHeadline(name, invitation.invitedBy, driveName ?? 'this drive'),
        line: invitedLine(agentNames),
        starters: invitedStarters(agentNames),
        orb: <ImagoOrb size="hero" live label="Imago" />,
        showcase: null,
      });
}
