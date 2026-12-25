import { describe, expect, it } from 'vitest';
import { workspaceLabelOf } from '../workspace-label';

describe('workspaceLabelOf', () => {
  it.each([
    ['an agent of the drive', { title: 'Researcher', isPrivate: false }, {}, 'Researcher'],
    ['a private agent in a shared drive', { title: 'Researcher', isPrivate: true }, {}, 'Agent'],
    ["a private agent in the person's own Home", { title: 'Researcher', isPrivate: true }, { inOwnHome: true }, 'Researcher'],
    ['an agent without a title', { title: ' ', isPrivate: false }, {}, 'Agent'],
    ["the person's own Imago", { title: 'My helper', isPrivate: false }, { isOwnImago: true, inOwnHome: true }, 'Imago'],
  ])('names the workspace of %s', (_, agent, place, expected) => {
    expect(workspaceLabelOf(agent, { isOwnImago: false, inOwnHome: false, ...place })).toBe(expected);
  });
});
