/**
 * Which shells offer "Continue with Apple". Only the Android app hides it: it has no native
 * Apple SDK, and Apple's web flow leaves the app without signing it in (#2559).
 *
 * The platform chain is real (useCapacitor, then the Capacitor bridge); only the globals
 * each shell injects are faked.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { OAuthButtons } from '../OAuthButtons';

const capacitor = (platform: string) => ({
  isNativePlatform: () => true,
  getPlatform: () => platform,
});

function renderButtons() {
  const onAppleClick = vi.fn();
  render(<OAuthButtons onGoogleClick={vi.fn()} onAppleClick={onAppleClick} />);
  return { onAppleClick };
}

afterEach(() => vi.unstubAllGlobals());

describe('OAuthButtons: Apple button by platform', () => {
  it.each([
    ['the iOS app', { Capacitor: capacitor('ios') }],
    ['a web browser', {}],
    ['the desktop app', { electron: { isDesktop: true } }],
  ])('given %s, shows a working Apple button', (_name, globals) => {
    Object.entries(globals).forEach(([key, value]) => vi.stubGlobal(key, value));

    const { onAppleClick } = renderButtons();
    fireEvent.click(screen.getByRole('button', { name: 'Continue with Apple' }));

    expect(onAppleClick).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: 'Continue with Google' })).toBeInTheDocument();
    expect(screen.getByText(/By continuing with Google or Apple, you confirm/)).toBeInTheDocument();
  });

  it('given the Android app, shows Google only', () => {
    vi.stubGlobal('Capacitor', capacitor('android'));

    renderButtons();

    expect(screen.getByRole('button', { name: 'Continue with Google' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Continue with Apple' })).not.toBeInTheDocument();
    expect(screen.getByText(/By continuing with Google, you confirm/)).toBeInTheDocument();
  });
});
