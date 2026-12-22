// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';

const { isCapacitorApp, openExternalUrl } = vi.hoisted(() => ({
  isCapacitorApp: vi.fn(() => false),
  openExternalUrl: vi.fn(),
}));
vi.mock('@/imago/retained/lib/capacitor-bridge', () => ({ isCapacitorApp }));
vi.mock('@/imago/retained/lib/navigation/app-navigation', () => ({ openExternalUrl }));

import { MarketingLink } from '../MarketingLink';

describe('MarketingLink', () => {
  beforeEach(() => {
    isCapacitorApp.mockReturnValue(false);
    openExternalUrl.mockReset();
  });

  it('given the web, should navigate to the page normally', () => {
    render(<MarketingLink href="/terms">Terms</MarketingLink>);
    const link = screen.getByRole('link', { name: 'Terms' });
    expect(link.getAttribute('href')).toBe('/terms');
    const notPrevented = fireEvent.click(link);
    expect(notPrevented).toBe(true);
    expect(openExternalUrl).not.toHaveBeenCalled();
  });

  it('given the native app, should open the embedded page (no site navigation) in the system browser sheet instead of the web view', () => {
    isCapacitorApp.mockReturnValue(true);
    render(<MarketingLink href="/privacy">Privacy Policy</MarketingLink>);
    const notPrevented = fireEvent.click(screen.getByRole('link', { name: 'Privacy Policy' }));
    expect(notPrevented).toBe(false);
    expect(openExternalUrl).toHaveBeenCalledWith(`${window.location.origin}/privacy?embed=1`);
  });

  it('given the native app and an absolute URL on another host, should open it unchanged', () => {
    isCapacitorApp.mockReturnValue(true);
    const eula = 'https://www.apple.com/legal/internet-services/itunes/dev/stdeula/';
    render(<MarketingLink href={eula}>Terms of Use</MarketingLink>);
    fireEvent.click(screen.getByRole('link', { name: 'Terms of Use' }));
    expect(openExternalUrl).toHaveBeenCalledWith(eula);
  });
});
