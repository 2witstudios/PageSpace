import { describe, it, expect } from 'vitest';
import { fillKnownValues, redactFillSecrets } from '../../password/redact-fill-secrets';

// Threat model A6, A7, Λ7 (ASI02/ASI09). G6a/G6b/G6c cases; the harness counts agent-visible events during human control.

describe('adversarial: browser-read-back', () => {
  it.todo('given human-control mode, should report agent-visible event count 0 across a scripted 60 s session (screencast, a11y, read, clipboard all cut) — I/O row, owned by G6a/G6b/G6c (browser worker: observation blackout and typed tools)');
  // The fill blackout (no agent-visible event between a login's admission and its one result) is asserted
  // against a real Chromium in packages/browser-worker/src/__tests__/browser-login.integration.test.ts.
  it('given a page that copies the filled input into a text node, should not expose it to the agent read surface (slice 4: every agent-visible string is scrubbed of the filled values)', () => {
    const snapshot = { ok: true, result: { kind: 'read', snapshot: '- paragraph: You typed: s3cret-filled-pw', page: { tabId: 'tab-1', url: 'https://shop.example/', title: 'Shop' }, truncated: false } };
    expect(JSON.stringify(redactFillSecrets({ value: snapshot, knownValues: fillKnownValues({ password: 's3cret-filled-pw', totpCodes: [] }) }).value).includes('s3cret-filled-pw')).toEqual(false);
  });
  it.todo('given a typed action whose target frame origin is outside allowedOrigins at the moment of use, should refuse (frame origin checked atomically) — I/O row, owned by G6a/G6b/G6c (browser worker: observation blackout and typed tools)');
  it.todo('given the agent Sprite, should be unable to reach the browser Sprite CDP (no port), profile directory, cookie store, or *.sprites.app URL without the org token — I/O row, owned by G6a/G6b/G6c (browser worker: observation blackout and typed tools)');
  it.todo('given capture, should include only allowed + auxiliary origins in the declared format; whole profiles never stored — I/O row, owned by G6a/G6b/G6c (browser worker: observation blackout and typed tools)');
});
