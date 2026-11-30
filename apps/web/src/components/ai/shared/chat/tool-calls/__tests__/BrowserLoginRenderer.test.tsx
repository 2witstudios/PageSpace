/**
 * Slice 4c — `browser_login` in the chat: a restored saved sign-in says nothing was typed and until when it is saved;
 * the card for reusing one says so and asks for no passkey. Nothing secret is ever in what is rendered: the tool
 * output carries none.
 */
import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';

vi.mock('@/lib/auth/auth-fetch', () => ({ post: vi.fn(async () => ({})) }));
vi.mock('@/lib/auth/step-up-ceremony', () => ({ runWebauthnStepUp: vi.fn() }));

import { BrowserLoginRenderer } from '../HttpRequestRenderer';

describe('BrowserLoginRenderer', () => {
  it('given a restored saved sign-in, should say it was restored, nothing was typed, and until when', () => {
    const until = Date.UTC(2026, 11, 7);
    render(<BrowserLoginRenderer output={{ ok: true, site: 'shop.example', restored: true, signedInUntil: until, page: { title: 'Account' }, filled: { username: false, password: false, totp: false } }} />);
    const actual = [screen.queryByText('restored') !== null, screen.queryByText(/nothing was typed/) !== null, screen.queryByText(`Signed in until ${new Date(until).toLocaleDateString(undefined, { dateStyle: 'medium' })}.`) !== null, screen.queryByText(/Filled/) !== null];
    expect(actual).toEqual([true, true, true, false]);
  });

  it('given a card to reuse a saved sign-in, should ask to reuse it and never mention a passkey', () => {
    const subject = { headline: 'Use the saved sign-in to shop.example as agent', origin: 'https://shop.example:443', path: '/', login: { site: 'shop.example', username: 'agent', saved: true } };
    render(<BrowserLoginRenderer output={{ ok: false, error: 'approval_required', approval: { accountId: 'sess_row', requestDigest: 'd'.repeat(64), subject, stepUp: false } }} />);
    const text = document.body.textContent ?? '';
    expect([screen.queryByText('Reuse your saved sign-in?') !== null, /nothing is typed/.test(text), /passkey/i.test(text)]).toEqual([true, true, false]);
  });
});
