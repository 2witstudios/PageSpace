/**
 * Which shells offer "Continue with Apple". The Android app hides it (no native Apple SDK,
 * and Apple's web flow leaves the app without signing it in, #2559). iOS and web browsers
 * keep it, and so does the desktop app, which completes Apple's web return through its
 * system-browser exchange-code handoff.
 *
 * The platform chain is real (useCapacitor / isDesktopPlatform, then the injected globals);
 * only the globals each shell injects are faked.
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

  it.each([
    ['the Android app', { Capacitor: capacitor('android') }],
  ])('given %s, shows Google only', (_name, globals) => {
    Object.entries(globals).forEach(([key, value]) => vi.stubGlobal(key, value));

    renderButtons();

    expect(screen.getByRole('button', { name: 'Continue with Google' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Continue with Apple' })).not.toBeInTheDocument();
    expect(screen.getByText(/By continuing with Google, you confirm/)).toBeInTheDocument();
  });
});
