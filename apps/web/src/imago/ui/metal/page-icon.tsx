import type { ReactNode } from 'react';
import type { IconName } from '../components/icon/icon-names';
import { renderIcon } from '../components/icon/icon.render';
import { AgentOrb } from './agent-orb/agent-orb';

/** The agent a page is, for the surfaces that draw an agent page as its orb; undefined for any other page. */
export const agentIdOf = (page: { readonly id: string; readonly type: string }): string | undefined =>
  page.type === 'AI_CHAT' ? page.id : undefined;

/** A page's icon in a list, a tab or a search result: its type's, or an agent's own orb, still until hovered. */
export const renderPageIcon = ({ icon, size, agentId, orbColor }: {
  readonly icon: IconName;
  readonly size: number;
  readonly agentId?: string | undefined;
  /** The page's stored orb colour, where the surface has it; else the orb looks it up. */
  readonly orbColor?: string | null | undefined;
}): ReactNode =>
  agentId === undefined ? renderIcon({ name: icon, size }) : <AgentOrb agentId={agentId} stored={orbColor} size="glyph" />;
