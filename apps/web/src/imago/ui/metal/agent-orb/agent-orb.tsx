'use client';

import type { ReactNode } from 'react';
import type { StreamingPhase } from '../../chat/chat-plugin';
import { ImagoOrb, type ImagoOrbProps } from '../imago-orb/imago-orb';
import { useAgentOrbColor } from './use-agent-orb-color';

export type AgentOrbProps = Omit<ImagoOrbProps, 'color' | 'mood'> & {
  /** The agent's page. Imago's own page is drawn as Imago. */
  readonly agentId: string;
  /** The page's own `orbColor`, from a surface that has the page (a trashed agent's is known only there). */
  readonly stored?: string | null | undefined;
  /** Where the agent's turn is, for a live orb. Without it Imago's follows its own chat, and any other agent's is idle. */
  readonly phase?: StreamingPhase | null;
};

/** An agent wherever it is named: its orb, in its own colour. */
export function AgentOrb({ agentId, stored, phase = null, ...orb }: AgentOrbProps): ReactNode {
  const color = useAgentOrbColor(agentId, stored);
  const followsImago = color === 'silver' && phase === null;
  return <ImagoOrb {...orb} color={color ?? 'pending'} {...(followsImago ? {} : { mood: phase ?? 'idle' })} />;
}
