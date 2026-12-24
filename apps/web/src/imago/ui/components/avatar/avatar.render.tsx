import type { ReactNode } from 'react';
import { AvatarPhoto } from './avatar-photo';
import type { Presence } from '../../types/presence/presence';
import { AgentOrb } from '../../metal/agent-orb/agent-orb';
import { renderPresenceDot } from '../presence-dot/presence-dot.render';
import {
  avatarClass,
  avatarInitialsClass,
  avatarPresenceClass,
  type AvatarSize,
} from './avatar-class';

export type AvatarProps = {
  readonly name: string;
  readonly src?: string | undefined;
  readonly presence?: Presence;
  readonly size?: AvatarSize;
  /** An AI agent's page: drawn as its orb. */
  readonly agentId?: string | undefined;
};

/* A stacked face is too small for two letters once its neighbour overlaps
   it, and so is a list row's; each shows one. The full name is always in
   the accessible label. */
const initials = (name: string, size: AvatarSize): string =>
  name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, size === 'stack' || size === 'xs' ? 1 : 2)
    .map((word) => word[0]?.toUpperCase() ?? '')
    .join('');

export function renderAvatar({
  name,
  src,
  presence,
  size = 'md',
  agentId,
}: AvatarProps): ReactNode {
  if (agentId !== undefined)
    return (
      <span className={avatarClass(size, 'agent')} data-agent="true">
        <AgentOrb agentId={agentId} size="face" />
        <span className="sr-only">{name}</span>
      </span>
    );
  return (
    <span className={avatarClass(size)}>
      <AvatarPhoto key={src} src={src}>
        <span className={avatarInitialsClass} aria-hidden="true">
          {initials(name, size)}
        </span>
      </AvatarPhoto>
      {presence ? (
        <span className={avatarPresenceClass}>{renderPresenceDot({ presence })}</span>
      ) : null}
      <span className="sr-only">{name}</span>
    </span>
  );
}
