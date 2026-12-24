'use client';

import type { ReactNode } from 'react';
import type { StreamingPhase } from '../../chat/chat-plugin';
import { ImagoOrb, type ImagoOrbProps } from '../imago-orb/imago-orb';
import { useAgentOrbColor } from './use-agent-orb-color';

export type AgentOrbProps = Omit<ImagoOrbProps, 'color' | 'mood'> & {
  /** The agent's page. Imago's own page is drawn as Imago. */
  readonly agentId: string;
  /** Where the agent's turn is, for a live orb. Imago's follows its own chat instead. */
  readonly phase?: StreamingPhase | null;
};

/** An agent wherever it is named: its orb, in its own colour. */
export function AgentOrb({ agentId, phase = null, ...orb }: AgentOrbProps): ReactNode {
  const color = useAgentOrbColor(agentId);
  return <ImagoOrb {...orb} color={color ?? 'pending'} {...(color === 'silver' ? {} : { mood: phase ?? 'idle' })} />;
}
