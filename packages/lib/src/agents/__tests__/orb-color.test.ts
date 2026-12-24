import { describe, it, expect } from 'vitest';
import { MARK_COLORS } from '../../avatars/avatar-core';
import { AGENT_ORB_COLORS, autoOrbColor, isAgentOrbColor, orbColorOf } from '../orb-color';

const ids = Array.from({ length: 500 }, (_, i) => `agent${i}x${i * 7}`);

describe('isAgentOrbColor', () => {
  it('keeps silver, and the slate that reads as silver, for Imago', () => {
    expect(['silver', 'slate', undefined].map(isAgentOrbColor)).toEqual([false, false, false]);
    expect(AGENT_ORB_COLORS.every(isAgentOrbColor)).toBe(true);
  });
});

describe('autoOrbColor', () => {
  it('gives an agent the same colour every time', () => {
    expect(ids.map(autoOrbColor)).toEqual(ids.map(autoOrbColor));
  });

  it('spreads agents over the whole palette except slate, which reads as Imago', () => {
    expect(new Set(ids.map(autoOrbColor))).toEqual(new Set(MARK_COLORS.filter((color) => color !== 'slate')));
  });
});

describe('orbColorOf', () => {
  it('uses the chosen colour', () => {
    expect(orbColorOf('a1', 'teal')).toBe('teal');
  });

  it('falls back to the automatic colour for none, an unknown one, or one that reads as Imago’s silver', () => {
    expect([null, '#fff', 'silver', 'slate'].map((chosen) => orbColorOf('a1', chosen))).toEqual(Array(4).fill(autoOrbColor('a1')));
  });
});
