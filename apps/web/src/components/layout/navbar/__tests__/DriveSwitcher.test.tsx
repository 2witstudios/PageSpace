import { cleanup, render, screen } from '@testing-library/react';
import { useParams } from 'next/navigation';
import { afterEach, describe, expect, test, vi } from 'vitest';
import type { Drive } from '@pagespace/lib/types';
import { useDriveStore } from '@/hooks/useDrive';
import DriveSwitcher from '../DriveSwitcher';

vi.mock('next/navigation', () => ({ useParams: vi.fn() }));
vi.mock('../DriveSwitcherDialog', () => ({ default: () => null }));
vi.mock('@/hooks/useMyOrganizations', () => ({
  useMyOrganizations: () => ({
    orgById: (id: string | null) => id === 'o1' ? { name: 'Northwind', avatarUrl: null } : null,
  }),
}));

const drive: Drive = {
  id: 'd1',
  name: 'Product',
  slug: 'product',
  ownerId: 'u1',
  isTrashed: false,
  trashedAt: null,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  isOwned: true,
};

const openSwitcher = (overrides: Partial<Drive> = {}, driveId?: string) => {
  useDriveStore.setState({ drives: [{ ...drive, ...overrides }], lastFetched: Date.now() });
  vi.mocked(useParams).mockReturnValue(driveId ? { driveId } : {});
  render(<DriveSwitcher />);
  return screen.getByRole('button', { name: driveId ? 'Product' : 'All drives' });
};

afterEach(() => {
  cleanup();
  useDriveStore.getState().reset();
});

describe('Classic sidebar drive switcher', () => {
  test.each([
    [{ orgId: 'o1', color: 'teal' }, 'P', 'bg-teal-600'],
    [{ avatarUrl: '/api/drives/d1/avatar' }, 'P', 'bg-primary'],
    [{ orgId: 'o1' }, 'N', 'bg-primary'],
  ])('shows the small decorative drive mark for %j', (overrides, initial, fill) => {
    const button = openSwitcher(overrides, drive.id);
    const mark = button.querySelector('span[aria-hidden="true"]');
    expect(mark).toHaveClass('h-[18px]', 'w-[18px]');
    expect(mark).toHaveTextContent(initial);
    expect(mark?.firstElementChild).toHaveClass(fill);
  });

  test('keeps the folder for an unmarked personal drive', () => {
    const button = openSwitcher({}, drive.id);
    expect(button.querySelector('.lucide-folder[aria-hidden="true"]')).toBeInTheDocument();
  });

  test('keeps the layers icon in All drives even when a marked drive is available', () => {
    const button = openSwitcher({ color: 'teal' });
    expect(button.querySelector('.lucide-layers[aria-hidden="true"]')).toBeInTheDocument();
  });
});
