// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mount, unmountAll } from '../../test-support/dom';
import { BrandChip } from './brand-chip';

const at = vi.hoisted(() => ({ path: '/' }));
vi.mock('@/imago/routing/navigation', () => ({
  useRouter: () => ({ push: vi.fn() }),
  usePathname: () => at.path,
  useParams: () => ({}),
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock('@/hooks/useMyOrganizations', () => ({
  useMyOrganizations: () => ({
    orgById: (id: string | null) => (id === 'o-northwind' ? { id, name: 'Northwind Labs', avatarUrl: null } : null),
  }),
}));

const drives = [
  { id: 'd-product', name: 'Product', kind: 'STANDARD', orgId: 'o-northwind' },
  { id: 'd-own', name: 'Garden', kind: 'STANDARD', orgId: null },
] as const;

/** Every control the chip shows, by name; the drive menu's hidden anchor is not one. */
const chipsAt = (path: string, currentId: string | null) => {
  at.path = path;
  const root = mount(<BrandChip currentId={currentId} drives={drives} />);
  const chips = [...root.querySelectorAll('button:not([aria-hidden="true"]), a')].map((chip) => chip.getAttribute('aria-label'));
  unmountAll();
  return chips;
};

afterEach(unmountAll);

describe('the header chip', () => {
  it('UI-3 is one chip: the drive in any drive, an org-owned one too; the org on its own pages; never both', () => {
    expect(chipsAt('/d-product/files/p1', 'd-product')).toEqual(['Switch drive: Product']);
    expect(chipsAt('/d-own', 'd-own')).toEqual(['Switch drive: Garden']);
    for (const path of ['/orgs/o-northwind', '/orgs/o-northwind/settings', '/orgs/o-northwind/settings/policies', '/orgs/o-northwind/drives']) {
      expect(chipsAt(path, 'd-product')).toEqual(['Switch workspace: Northwind Labs']);
    }
  });

  it('UI-3 (partial) an org the viewer does not belong to is never named by its id', () => {
    expect(chipsAt('/orgs/o-other/settings', null)).toEqual(['Switch drive: All drives']);
  });
});
