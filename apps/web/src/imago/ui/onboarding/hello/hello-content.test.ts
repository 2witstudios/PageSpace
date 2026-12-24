import { AGENT_ORB_COLORS } from '@pagespace/lib/agents/orb-color';
import { describe, test } from 'vitest';
import { assert } from 'riteway/vitest';
import { PLACES, tourStops } from '../tour/tour-stops';
import { HELLO_HEADLINE, HELLO_STARTERS, helloLine, invitedHeadline, invitedLine, invitedStarters, ROLES } from './hello-content';

describe('invited words', () => {
  test('who added them, and to what', () => {
    assert({
      given: 'a known inviter, one whose account is gone, and a person with no name',
      should: 'name whoever can be named',
      actual: [invitedHeadline('Sam', 'Dana', 'Oakfield Studio'), invitedHeadline('Sam', null, 'Oakfield Studio'), invitedHeadline(null, 'Dana', 'Oakfield Studio')],
      expected: ['Hi Sam. Dana added you to Oakfield Studio.', 'Hi Sam. Welcome to Oakfield Studio.', 'Hi. Dana added you to Oakfield Studio.'],
    });
  });

  test('the agents they can open', () => {
    assert({
      given: 'none, one, two and five agents',
      should: 'name up to three and count the rest',
      actual: [[], ['Studio guide'], ['Studio guide', 'Researcher'], ['A', 'B', 'C', 'D', 'E']].map(invitedLine),
      expected: [
        'I’m Imago. Ask about the work, or build an agent of your own.',
        'I’m Imago. This team already has one agent: Studio guide. Ask about the work, or build an agent of your own.',
        'I’m Imago. This team already has two agents: Studio guide and Researcher. Ask about the work, or build an agent of your own.',
        'I’m Imago. This team already has five agents: A, B, C and 2 more. Ask about the work, or build an agent of your own.',
      ],
    });
  });

  test('ways to start', () => {
    assert({ given: 'a drive with no agents', should: 'not offer to ask about them', actual: invitedStarters([]), expected: ['Catch me up on what the team is doing', 'Show me around'] });
  });
});

describe('fixed copy', () => {
  test('no promise of a built tool', () => {
    const stops = [true, false].flatMap((phone) => tourStops({ phone, driveId: 'd1', agentId: 'a1', home: true }));
    const words = [HELLO_HEADLINE, helloLine('Sam'), ...HELLO_STARTERS, ...ROLES.flatMap((role) => [role.title, role.line, ...role.uses]), ...stops.map((stop) => stop.body), ...PLACES.flat()].join(' ');
    assert({
      given: 'every fixed word on the Hello screen and the tour',
      should: 'never say Imago will write, make or test a tool, which a Free account may not be able to have',
      actual: /(make|write|build|test|bring)[^.]*\btools?\b/i.test(words),
      expected: false,
    });
  });

  test('role orbs', () => {
    assert({
      given: 'the roles',
      should: 'each wear colours an agent can have, never Imago’s silver',
      actual: ROLES.every((role) => role.colors.length > 0 && role.colors.every((color) => AGENT_ORB_COLORS.includes(color))),
      expected: true,
    });
  });
});
