import type { ReactNode } from 'react';
import { renderAvatar, type AvatarProps } from '../avatar/avatar.render';
import {
  avatarGroupClass,
  avatarGroupFaceClass,
  avatarGroupRestClass,
} from './avatar-group-class';

export type AvatarGroupProps = {
  readonly faces: readonly Pick<AvatarProps, 'name' | 'src' | 'agentId'>[];
  /** How many faces before the rest are counted; at least one is always drawn. */
  readonly shown?: number;
  /** Leads the group's accessible name, such as "Assigned to". */
  readonly label?: string;
};

/** Overlapping 24px ringed faces, then "+N" for the rest. */
export function renderAvatarGroup({
  faces,
  shown = 3,
  label,
}: AvatarGroupProps): ReactNode {
  if (faces.length === 0) return null;
  const visible = faces.slice(0, Math.max(1, Math.floor(shown) || 1));
  const rest = faces.length - visible.length;
  const everyone = faces.map(({ name }) => name).join(', ');
  return (
    <span
      className={avatarGroupClass}
      role="img"
      aria-label={label ? `${label} ${everyone}` : everyone}
    >
      {visible.map((face, index) => (
        <span key={`${index}:${face.name}`} className={avatarGroupFaceClass}>
          {renderAvatar({ ...face, size: 'stack' })}
        </span>
      ))}
      {rest > 0 ? <span className={avatarGroupRestClass}>{`+${rest}`}</span> : null}
    </span>
  );
}
