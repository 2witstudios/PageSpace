import type { AgentOrbColor } from '@pagespace/lib/agents/orb-color';
import { cn } from '../../cn';

/**
 * Where Imago's orb is drawn (docs/imago/liquid-metal-engine.md "Where Imago appears"): the
 * empty chat's hero, a post's author, the rail's Chat tile, the chat head's tile, a picker row, the
 * glyph it takes in lists, tabs and the Ask buttons, and an agent's face among people's.
 */
export type OrbSize = 'hero' | 'team' | 'avatar' | 'rail' | 'tile' | 'row' | 'glyph' | 'face';

const sizes: Readonly<Record<OrbSize, string>> = {
  hero: 'size-orb-hero',
  /** One of several roles standing together (the Hello screen's "Whole team"): they overlap a little. */
  team: 'size-orb-team -mx-2',
  /** A post's author, beside the people's faces. */
  avatar: 'size-avatar-sm',
  rail: 'size-orb-rail',
  tile: 'size-orb-tile',
  /** Overhangs its slot: laid out as a 30px agent tile, drawn larger. */
  row: 'size-orb-row -m-orb-row-overhang',
  glyph: 'size-orb-glyph',
  /** An agent's avatar: overhangs the round face it is clipped to, so the ball fills it. */
  face: 'size-orb-face',
};

/** What the orb sits on, when that is not the page: the engine lights it for that surface. */
export type OrbSurface = 'dark';

/** What the metal is: Imago's silver, an agent's colour, or an agent's colour still loading. */
export type OrbTint = AgentOrbColor | 'silver' | 'pending';

export const orbSizes = Object.keys(sizes) as readonly OrbSize[];

/** The orb's canvas: a block of its size; without the engine, a still chrome ball. */
export const imagoOrbClass = (size: OrbSize, fallback: boolean): string =>
  cn('block flex-none', sizes[size], fallback && 'orb-chrome');
