import { describe, it, expect, vi, afterEach } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';

const { mockOnPrem, mockIsNative, mockIsDesktop } = vi.hoisted(() => ({
  mockIsDesktop: vi.fn(() => false),
  mockOnPrem: vi.fn(() => false),
  mockIsNative: vi.fn(() => false),
}));
vi.mock('@/lib/deployment-mode', () => ({ isOnPrem: mockOnPrem }));
vi.mock('@/lib/desktop-auth', () => ({ isDesktopPlatform: mockIsDesktop }));
vi.mock('@/hooks/useCapacitor', () => ({ useCapacitor: () => ({ isNative: mockIsNative() }) }));

import { useContext } from 'react';
import { MotionConfigContext } from 'motion/react';
import { useConsentStore } from '@/stores/useConsentStore';
import { AuthLayout } from '../AuthLayout';

describe('AuthLayout', () => {
  afterEach(() => {
    mockOnPrem.mockReturnValue(false);
    mockIsNative.mockReturnValue(false);
    mockIsDesktop.mockReturnValue(false);
  });

  it('renders one card headed by the PageSpace logo', () => {
    render(<AuthLayout><p>card</p></AuthLayout>);
    const card = screen.getByTestId('auth-frame-card');
    const brand = within(card).getByTestId('auth-frame-brand');
    const logo = within(brand).getByRole('img', { name: 'PageSpace' });
    // The real app icon, the file the marketing header uses, not a drawn glyph.
    expect(logo).toHaveAttribute('src', expect.stringContaining('android-chrome-192x192'));
    expect(screen.getAllByRole('img')).toHaveLength(1);
    expect(card).toHaveClass('w-full', 'max-w-[420px]', 'bg-auth-card', 'rounded-2xl');
    expect(within(card).getByText('card')).toBeInTheDocument();
  });

  it('fades the glow in from the page color, so no band shows under the status bar', () => {
    const { container } = render(<AuthLayout>x</AuthLayout>);
    const frame = container.querySelector('[data-auth-frame]');
    // The fade must be the topmost layer, from the opaque page color to that same color at zero alpha
    // (WebKit draws a fade to `transparent` as a gray band).
    expect(frame?.className).toContain('bg-[linear-gradient(var(--background),oklch(from_var(--background)_l_c_h/0)_120px),radial-gradient(');
    expect(frame?.className).not.toContain('transparent');
  });

  it('shows the site links under the card, with working cookie preferences', () => {
    render(<AuthLayout>x</AuthLayout>);
    const footer = within(screen.getByRole('contentinfo'));
    expect(footer.getByRole('link', { name: 'Terms' })).toHaveAttribute('href', '/terms');
    expect(footer.getByRole('link', { name: 'Privacy' })).toHaveAttribute('href', '/privacy');
    expect(footer.getByText(/^Download for/)).toHaveTextContent('Download for iPhone and desktop');
    expect(footer.getByRole('link', { name: 'Download for iPhone' })).toHaveAttribute(
      'href',
      'https://apps.apple.com/app/pagespace/id6758412300',
    );
    expect(footer.getByRole('link', { name: 'Download for desktop' })).toHaveAttribute(
      'href',
      'https://pagespace.ai/downloads',
    );
    fireEvent.click(footer.getByRole('button', { name: 'Cookie preferences' }));
    expect(useConsentStore.getState().reopenRequested).toBe(true);
  });

  it('given a native app, keeps only Terms and Privacy: it has no cookie banner and is already the download', () => {
    mockIsNative.mockReturnValue(true);
    render(<AuthLayout>x</AuthLayout>);
    const footer = within(screen.getByRole('contentinfo'));
    expect(footer.getAllByRole('link').map((link) => link.textContent)).toEqual(['Terms', 'Privacy']);
    expect(footer.queryByRole('button')).not.toBeInTheDocument();
  });

  it('given the desktop app, offers only the iPhone app and keeps the cookie preferences', () => {
    mockIsDesktop.mockReturnValue(true);
    render(<AuthLayout>x</AuthLayout>);
    const footer = within(screen.getByRole('contentinfo'));
    expect(footer.getByText(/^Download for/)).toHaveTextContent(/^Download for iPhone$/);
    expect(footer.queryByRole('link', { name: 'Download for desktop' })).not.toBeInTheDocument();
    expect(footer.getByRole('button', { name: 'Cookie preferences' })).toBeInTheDocument();
  });

  it('tells the animations inside it to follow the reduced-motion setting', () => {
    function Probe() {
      return <p>{`motion: ${useContext(MotionConfigContext).reducedMotion}`}</p>;
    }
    render(<AuthLayout><Probe /></AuthLayout>);
    expect(screen.getByText('motion: user')).toBeInTheDocument();
  });

  it('given on-prem, which has no marketing site, shows no site links', () => {
    mockOnPrem.mockReturnValue(true);
    render(<AuthLayout>x</AuthLayout>);
    expect(screen.queryByRole('contentinfo')).not.toBeInTheDocument();
  });

  it('given a signed-in viewer, shows the Signed in as avatar', () => {
    render(<AuthLayout signedInAs="Ada Lovelace">x</AuthLayout>);
    expect(screen.getByRole('img', { name: 'Signed in as Ada Lovelace' })).toHaveTextContent('A');
  });
});
