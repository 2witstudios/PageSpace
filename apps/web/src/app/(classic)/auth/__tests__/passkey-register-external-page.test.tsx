import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';

import { PasskeyRegisterExternalView } from '@/components/auth/PasskeyRegisterExternalView';

const noop = () => {};

/**
 * The confirm card splits each field across a label <span> and a value element
 * (the name's value is wrapped in <bdi>), so match on a paragraph's normalized
 * full text rather than a single text node.
 */
const paragraph = (expected: string) => (_content: string, el: Element | null) =>
  el?.tagName === 'P' && (el.textContent ?? '').replace(/\s+/g, ' ').trim() === expected;

describe('PasskeyRegisterExternalView', () => {
  it('renders a loading state while the account is being checked', () => {
    render(<PasskeyRegisterExternalView status={{ kind: 'loading' }} onConfirm={noop} />);
    expect(screen.getByText(/checking your account/i)).toBeInTheDocument();
  });

  it('shows which account the passkey will be added to (email first) and requires a click', () => {
    const onConfirm = vi.fn();
    render(
      <PasskeyRegisterExternalView
        status={{ kind: 'confirm', name: 'Ada Lovelace', maskedEmail: 'ad***@example.com' }}
        onConfirm={onConfirm}
      />,
    );
    expect(screen.getByText(paragraph('Email: ad***@example.com'))).toBeInTheDocument();
    expect(screen.getByText(paragraph('Name: Ada Lovelace'))).toBeInTheDocument();
    expect(screen.getByText(/only continue if you just chose add passkey in the pagespace desktop app/i)).toBeInTheDocument();
    // The name value is isolated in its own bidi context.
    expect(screen.getByText('Ada Lovelace').tagName).toBe('BDI');
    // Nothing happens until the person clicks.
    expect(onConfirm).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: /add passkey/i }));
    expect(onConfirm).toHaveBeenCalledTimes(1);
  });

  it('caps a long account name so it can not distort the card', () => {
    const longName = 'Z'.repeat(200);
    render(
      <PasskeyRegisterExternalView
        status={{ kind: 'confirm', name: longName, maskedEmail: 'zz***@example.com' }}
        onConfirm={() => {}}
      />,
    );
    // The echoed name is truncated well under its raw length, ending in an ellipsis.
    expect(screen.queryByText(new RegExp(longName))).not.toBeInTheDocument();
    const bdi = screen.getByText(/^Z+…$/);
    expect(bdi.tagName).toBe('BDI');
    expect(Array.from(bdi.textContent ?? '').length).toBeLessThanOrEqual(64);
  });

  it('neutralizes a bidi-override name so it cannot reorder the card', () => {
    // RLO + text that would visually reverse if left in the document flow.
    render(
      <PasskeyRegisterExternalView
        status={{ kind: 'confirm', name: '\u202EEmail: evil@attacker.test', maskedEmail: 'ad***@example.com' }}
        onConfirm={noop}
      />,
    );
    // The control char (\p{C}) is stripped and the value sits in its own <bdi>.
    const bdi = screen.getByText('Email: evil@attacker.test');
    expect(bdi.tagName).toBe('BDI');
    expect(bdi.textContent).not.toContain('\u202E');
  });

  it('collapses wide and zero-width spaces so a name cannot forge a second line', () => {
    // Full-width spaces (U+3000, \p{Z}) + a zero-width space (U+200B, \p{C}).
    render(
      <PasskeyRegisterExternalView
        status={{
          kind: 'confirm',
          name: 'Ada\u3000\u3000\u200bLovelace',
          maskedEmail: 'ad***@example.com',
        }}
        onConfirm={noop}
      />,
    );
    expect(screen.getByText('Ada Lovelace').tagName).toBe('BDI');
  });

  it('keeps an emoji name intact and counts it as one character when capping', () => {
    render(
      <PasskeyRegisterExternalView
        status={{ kind: 'confirm', name: '👩‍💻 Ada', maskedEmail: 'ad***@example.com' }}
        onConfirm={noop}
      />,
    );
    // The ZWJ inside the emoji is \p{C} and is stripped, but the base glyphs remain.
    const bdi = screen.getByText(/Ada$/);
    expect(bdi.tagName).toBe('BDI');
  });

  it('falls back to a label when the name is empty after sanitizing', () => {
    render(
      <PasskeyRegisterExternalView
        status={{ kind: 'confirm', name: '\u200b\u200b', maskedEmail: 'ad***@example.com' }}
        onConfirm={noop}
      />,
    );
    expect(screen.getByText('Unnamed account').tagName).toBe('BDI');
  });

  it('points to the browser when opened in the desktop app window', () => {
    render(<PasskeyRegisterExternalView status={{ kind: 'open-in-browser' }} onConfirm={noop} />);
    expect(screen.getByText(/open pagespace in your browser/i)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /add passkey/i })).not.toBeInTheDocument();
  });

  it('warns and stops when the browser is signed in as a different account', () => {
    render(<PasskeyRegisterExternalView status={{ kind: 'session-mismatch' }} onConfirm={noop} />);
    expect(screen.getByText(/signed in as a different account/i)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /add passkey/i })).not.toBeInTheDocument();
  });

  it('renders a running state while the ceremony is running', () => {
    render(<PasskeyRegisterExternalView status={{ kind: 'running' }} onConfirm={noop} />);
    expect(screen.getByText(/adding your passkey/i)).toBeInTheDocument();
  });

  it('renders a redirecting message when the deep link is ready', () => {
    render(<PasskeyRegisterExternalView status={{ kind: 'redirecting' }} onConfirm={noop} />);
    expect(screen.getByText(/returning to the desktop app/i)).toBeInTheDocument();
  });

  it('renders a softer "already set up" header when code=ALREADY_REGISTERED', () => {
    render(
      <PasskeyRegisterExternalView
        status={{
          kind: 'error',
          message:
            'A passkey is already registered on this device. To add another, use a different device, a security key, or iCloud Keychain from another Mac or iPhone.',
          code: 'ALREADY_REGISTERED',
        }}
        onConfirm={noop}
      />,
    );
    expect(screen.getByText(/this device is already set up/i)).toBeInTheDocument();
    expect(screen.getByText(/already registered on this device/i)).toBeInTheDocument();
    expect(screen.queryByText(/registration failed/i)).not.toBeInTheDocument();
  });

  it('renders a "Registration cancelled" header when code=CANCELLED', () => {
    render(
      <PasskeyRegisterExternalView
        status={{
          kind: 'error',
          message: 'Registration was cancelled',
          code: 'CANCELLED',
        }}
        onConfirm={noop}
      />,
    );
    expect(screen.getByText(/registration cancelled/i)).toBeInTheDocument();
    expect(screen.queryByText(/registration failed/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/this device is already set up/i)).not.toBeInTheDocument();
  });

  it('renders a generic "Registration failed" header for uncoded errors', () => {
    render(
      <PasskeyRegisterExternalView
        status={{ kind: 'error', message: 'network failure' }}
        onConfirm={noop}
      />,
    );
    expect(screen.getByText(/registration failed/i)).toBeInTheDocument();
    expect(screen.getByText(/network failure/i)).toBeInTheDocument();
    expect(screen.queryByText(/this device is already set up/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/registration cancelled/i)).not.toBeInTheDocument();
  });

  it('offers a Try again button for a retryable error and calls onRetry', () => {
    const onRetry = vi.fn();
    render(
      <PasskeyRegisterExternalView
        status={{ kind: 'error', message: 'Could not check your session, please try again', retryable: true }}
        onConfirm={noop}
        onRetry={onRetry}
      />,
    );
    // A retryable failure is framed softly, not as a hard "Registration failed".
    expect(screen.queryByText(/registration failed/i)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /try again/i }));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it('does not offer Try again for a non-retryable error', () => {
    render(
      <PasskeyRegisterExternalView
        status={{ kind: 'error', message: 'network failure' }}
        onConfirm={noop}
        onRetry={vi.fn()}
      />,
    );
    expect(screen.queryByRole('button', { name: /try again/i })).not.toBeInTheDocument();
    expect(screen.getByText(/registration failed/i)).toBeInTheDocument();
  });
});
