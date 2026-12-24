// @vitest-environment jsdom
import { act } from 'react';
import { afterEach, beforeEach, describe, test, vi } from 'vitest';
import { assert } from 'riteway/vitest';
import { click, mount, unmountAll } from '../../test-support/dom';
import { ROLES } from './hello-content';
import { ROLE_MS, RoleShowcase } from './role-showcase';

const reduced = (matches: boolean) => vi.stubGlobal('matchMedia', () => ({ matches, addEventListener: () => {}, removeEventListener: () => {} }));
const shownRole = (container: HTMLElement) => container.querySelector('h3')?.textContent;
const wait = (roles: number) => act(() => { vi.advanceTimersByTime(ROLE_MS * roles); });

beforeEach(() => { vi.useFakeTimers(); reduced(false); });
afterEach(() => { unmountAll(); vi.useRealTimers(); vi.unstubAllGlobals(); });

describe('RoleShowcase', () => {
  test('by itself', () => {
    const container = mount(<RoleShowcase paused={false} />);
    const seen = [shownRole(container)];
    wait(1);
    seen.push(shownRole(container));
    wait(ROLES.length - 1);
    seen.push(shownRole(container));
    assert({ given: 'nobody touching it', should: 'take each role in turn, and come round again', actual: seen, expected: [ROLES[0]!.title, ROLES[1]!.title, ROLES[0]!.title] });
  });

  test('a role picked', () => {
    const container = mount(<RoleShowcase paused={false} />);
    click(container.querySelectorAll('button')[3]!);
    wait(2);
    assert({ given: 'the person picking one', should: 'stay on it', actual: shownRole(container), expected: ROLES[3]!.title });
  });

  test.each([['the person writing', true, false], ['reduced motion', false, true]])('%s', (given, paused, still) => {
    reduced(still);
    const container = mount(<RoleShowcase paused={paused} />);
    wait(3);
    assert({ given, should: 'hold still', actual: shownRole(container), expected: ROLES[0]!.title });
  });
});
