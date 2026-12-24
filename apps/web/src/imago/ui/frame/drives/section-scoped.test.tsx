// @vitest-environment jsdom
import { afterEach, expect, test, vi } from 'vitest';
import { mount, unmountAll } from '../../test-support/dom';
import { SectionScoped } from './section-scoped';

const navigation = vi.hoisted(() => ({ search: '' }));
vi.mock('@/imago/routing/navigation', () => ({
  useSearchParams: () => new URLSearchParams(navigation.search),
}));

afterEach(unmountAll);

test.each([
  ['', 'this drive'],
  ['scope=all&date=2026-12-02', 'every drive'],
])('Calendar renders the scope in %s', (search, expected) => {
  navigation.search = search;
  const container = mount(
    <SectionScoped driveId="home" all={<p>every drive</p>} drive={<p>this drive</p>} />,
  );
  expect(container.textContent).toBe(expected);
});
