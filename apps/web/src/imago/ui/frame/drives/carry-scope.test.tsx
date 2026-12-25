// @vitest-environment jsdom
import { afterEach, describe, test, vi } from 'vitest';
import { assert } from 'riteway/vitest';
// By its own path: these tests' config stands next/link in for the alias.
import Link from '../../../routing/link';
import { useRouter } from '@/imago/routing/navigation';
import { mount, unmountAll } from '../../test-support/dom';
import { stageFor } from '../stage/stage';
import { BrowsingScope } from './browsing-scope';
import { chooseDrive, scopeDriveOf, withScope } from './section-scope';

const push = vi.hoisted(() => vi.fn());
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push, replace: vi.fn(), prefetch: vi.fn() }),
  usePathname: () => '/d/beta',
  useParams: vi.fn(),
  useSearchParams: vi.fn(),
  useSelectedLayoutSegment: vi.fn(),
  useSelectedLayoutSegments: vi.fn(),
}));

afterEach(unmountAll);

const choiceAt = (path: string) => scopeDriveOf(stageFor(path));

describe('withScope()', () => {
  test('the drive choice on an address', () => {
    assert({
      given: 'a page of Beta, with All drives, Alpha and Beta chosen',
      should: 'name the choice only where the path does not already say it',
      actual: [null, 'alpha', 'beta'].map((choice) => withScope('/beta/files/plan?x=1#end', choice)),
      expected: ['/beta/files/plan?x=1&scope=all#end', '/beta/files/plan?x=1&scope=drive%3Aalpha#end', '/beta/files/plan?x=1#end'],
    });

    assert({
      given: 'places that belong to no drive',
      should: 'mean All drives unless a drive is named',
      actual: ['/dm/c1', '/account', '/notifications', '/orgs/o1', '/p/plan'].flatMap((path) => [withScope(path, null), withScope(path, 'alpha')]),
      expected: ['/dm/c1', '/account', '/notifications', '/orgs/o1', '/p/plan'].flatMap((path) => [path, `${path}?scope=drive%3Aalpha`]),
    });

    assert({
      given: 'home, a bare query and another site',
      should: 'leave them as written',
      actual: ['/', '?c=1', 'https://example.com/a', '//example.com/a'].map((href) => withScope(href, 'alpha')),
      expected: ['/', '?c=1', 'https://example.com/a', '//example.com/a'],
    });
  });

  test('read back', () => {
    const places = ['/beta', '/beta/files/plan', '/beta/messages/ops', '/beta/tasks/view/today', '/beta/settings', '/beta/members/all', '/beta/workflows', '/beta/trash/view', '/beta/activity', '/dm/c1', '/account', '/account/billing', '/notifications'];
    assert({
      given: 'every kind of place, with All drives and with Alpha chosen',
      should: 'keep the choice in all of them',
      actual: places.flatMap((path) => [choiceAt(withScope(path, null)), choiceAt(withScope(path, 'alpha'))]),
      expected: places.flatMap(() => [null, 'alpha']),
    });

    assert({
      given: 'a choice that is no drive id',
      should: 'read as the drive in the path',
      actual: choiceAt('/beta/files?scope=drive%3A..%2Fx'),
      expected: 'beta',
    });
  });
});

describe('links and the router inside Imago', () => {
  const Go = ({ href }: { readonly href: string }) => {
    const router = useRouter();
    return <button type="button" onClick={() => router.push(href)}>Go</button>;
  };
  const followed = (choice: string | null, href: string) => {
    push.mockClear();
    const host = mount(<BrowsingScope value={choice}><Link href={href}>Open</Link><Go href={href} /></BrowsingScope>);
    host.querySelector('button')?.click();
    return [host.querySelector('a')?.getAttribute('href'), push.mock.calls[0]?.[0]];
  };

  test('opening something keeps the choice', () => {
    assert({
      given: 'All drives, Alpha and Beta chosen, and a page of Beta opened',
      should: 'keep each choice',
      actual: [null, 'alpha', 'beta'].map((choice) => followed(choice, '/beta/files/plan')),
      expected: ['/d/beta/files/plan?scope=all', '/d/beta/files/plan?scope=drive%3Aalpha', '/d/beta/files/plan'].map((href) => [href, href]),
    });

    assert({
      given: 'an address that already names a choice',
      should: 'go by it',
      actual: followed('alpha', '/beta/files?scope=all'),
      expected: ['/d/beta/files?scope=all', '/d/beta/files?scope=all'],
    });
  });

  test('the picker changes it', () => {
    assert({
      given: 'Beta picked while All drives is chosen',
      should: "go to Beta's plain address",
      actual: followed(null, chooseDrive('/beta/files', 'beta')),
      expected: ['/d/beta/files', '/d/beta/files'],
    });
  });

  test('outside the shell', () => {
    push.mockClear();
    const host = mount(<Link href="/beta/files">Open</Link>);
    assert({
      given: 'no choice to keep',
      should: 'leave the address alone',
      actual: host.querySelector('a')?.getAttribute('href'),
      expected: '/d/beta/files',
    });
  });
});
