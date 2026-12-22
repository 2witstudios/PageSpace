// @vitest-environment jsdom
import Link from '@/imago/routing/link';
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { RailTileMenu } from './rail';

afterEach(() => {
  cleanup();
  delete (window as Window & { Capacitor?: unknown }).Capacitor;
});

const renderTile = (href: string | null = '/d1/files') =>
  render(
    <RailTileMenu label="Files" href={href}>
      <Link href="/d1/files" aria-label="Files">
        F
      </Link>
    </RailTileMenu>,
  );

describe('RailTileMenu (IMX-6.8)', () => {
  it('offers Open in new tab on a right-click', () => {
    renderTile();
    fireEvent.contextMenu(screen.getByRole('link', { name: 'Files' }));
    const item = screen.getByRole('menuitem', { name: 'Open in new tab' });
    expect(screen.getByRole('menu', { name: 'Actions for Files' })).toBeTruthy();
    expect([item.getAttribute('href'), item.getAttribute('target')]).toEqual(['/d1/files', '_blank']);
  });

  it('opens from the menu key on the focused tile', () => {
    renderTile();
    fireEvent.keyDown(screen.getByRole('link', { name: 'Files' }), { key: 'ContextMenu' });
    expect(screen.getByRole('menuitem', { name: 'Open in new tab' })).toBeTruthy();
  });

  it('offers nothing in the native app, where a new tab is Safari without the session', () => {
    (window as Window & { Capacitor?: unknown }).Capacitor = { isNativePlatform: () => true, getPlatform: () => 'ios' };
    renderTile();
    fireEvent.contextMenu(screen.getByRole('link', { name: 'Files' }));
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('leaves a tile with nowhere to go alone', () => {
    const { container } = renderTile(null);
    expect(container.querySelector('button')).toBeNull();
  });
});
