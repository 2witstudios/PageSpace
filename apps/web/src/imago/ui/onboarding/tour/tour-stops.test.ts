import { describe, test } from 'vitest';
import { assert } from 'riteway/vitest';
import { ANCHORS, bodyFor, tourStops } from './tour-stops';

const shape = (options: Parameters<typeof tourStops>[0]) => tourStops(options).map((stop) => [stop.id, stop.path, stop.anchors[0]]);

describe('tourStops()', () => {
  test('on a computer', () => {
    assert({
      given: 'an agent to show',
      should: 'keep its page open throughout, and point at the list, the agent’s settings tab, Imago and the rail',
      actual: shape({ phone: false, driveId: 'd1', agentId: 'a1', home: true }),
      expected: [
        ['pages', '/d1/files/a1', ANCHORS.list], ['agent', '/d1/files/a1', ANCHORS.agentSettings], ['imago', '/d1/files/a1', ANCHORS.chat], ['places', '/d1/files/a1', ANCHORS.rail],
      ],
    });
  });

  test('on a phone', () => {
    assert({
      given: 'one screen at a time',
      should: 'move between the list and the page, and point at the settings tab, Ask and Open sidebar',
      actual: shape({ phone: true, driveId: 'd1', agentId: 'a1', home: true }),
      expected: [
        ['pages', '/d1/files', ANCHORS.list], ['agent', '/d1/files/a1', ANCHORS.agentSettings], ['imago', '/d1/files', ANCHORS.ask], ['places', '/d1/files', ANCHORS.openSidebar],
      ],
    });
  });

  test('no agent', () => {
    assert({
      given: 'a drive without one',
      should: 'leave its stop out',
      actual: shape({ phone: false, driveId: 'd1', agentId: null, home: false }).map(([id]) => id),
      expected: ['pages', 'imago', 'places'],
    });
  });

  test('a drive that is not Home', () => {
    const [first] = tourStops({ phone: false, driveId: 'd1', agentId: null, home: false });
    assert({ given: 'someone else’s drive', should: 'not call it theirs', actual: first?.body.includes('yours'), expected: false });
  });

  test('Imago folded away', () => {
    const stop = tourStops({ phone: false, driveId: 'd1', agentId: null, home: true })[1]!;
    assert({
      given: 'the chat on screen, and then only its Ask button',
      should: 'say how to open it only when it has to be opened',
      actual: [bodyFor(stop, ANCHORS.chat), bodyFor(stop, ANCHORS.ask)].map((body) => body.startsWith('Press Ask')),
      expected: [false, true],
    });
  });
});
