/**
 * Slice 4c (review #3054) — the saved-sign-in replies are parsed, not cast: a 200 that is not one of a route's shapes
 * is `plane_unavailable` (for a put, an uncertain outcome the caller cleans up), and the put body's bindings are
 * validated before ingest reads them.
 */
import { describe, it, expect } from 'vitest';
import { createPlaneClient } from '../plane-client';
import { planeSessionPutBody } from '../executor/plane-wire';

const clientAnswering = (reply: unknown) =>
  createPlaneClient({ baseUrl: 'http://plane.test', secret: 's'.repeat(64), fetchImpl: (async () => new Response(JSON.stringify(reply), { status: 200, headers: { 'content-type': 'application/json' } })) as typeof fetch });
const SEALED = { v: 1, epk: 'E'.repeat(43), iv: 'I'.repeat(16), ct: 'c', tag: 'T'.repeat(22) };
const KEY = { keyId: 'ck_1', publicKey: 'P'.repeat(43) };
const RESTORE = { grant: {}, signature: 'x', origin: 'https://shop.example', sealTo: { fillId: 'f'.repeat(20), publicKey: 'P'.repeat(43) }, run: { human: { userId: 'u', sessionId: null }, agentPageId: null, conversationId: 'c', runId: 'r' } } as never;
const PUT = { ref: { tenantId: 't', accountId: 'a', kind: 'session' }, sealed: SEALED, notAfter: 1, bindings: { kind: 'session', allowedOrigins: ['https://shop.example:443'] }, scope: {}, consenters: { kind: 'owner' } } as never;

describe('plane client — saved-sign-in replies', () => {
  it('given well-formed replies, should pass them through', async () => {
    const actual = [await clientAnswering({ ok: true, key: KEY }).captureKey(), await clientAnswering({ ok: true, version: 1 }).sessionPut(PUT), await clientAnswering({ ok: true, sealed: SEALED, expiresAt: 5 }).browserRestore(RESTORE), await clientAnswering({ ok: false, reason: 'refused' }).browserRestore(RESTORE)];
    expect(actual).toEqual([{ ok: true, key: KEY }, { ok: true, version: 1 }, { ok: true, sealed: SEALED, expiresAt: 5 }, { ok: false, reason: 'refused' }]);
  });

  it('given a 200 that is not the route’s shape (no key, no version, no sealed blob), should answer plane_unavailable', async () => {
    const actual = [await clientAnswering({ ok: true }).captureKey(), await clientAnswering({ ok: true, key: { keyId: 'k', publicKey: 'short' } }).captureKey(), await clientAnswering({ ok: true }).sessionPut(PUT), await clientAnswering({ ok: true }).browserRestore(RESTORE), await clientAnswering('nonsense').browserRestore(RESTORE)];
    expect(actual).toEqual(actual.map(() => ({ ok: false, reason: 'plane_unavailable' })));
  });
});

describe('planeSessionPutBody', () => {
  it('given bindings with no stored sites, or not a session’s, should refuse the body before ingest reads it', () => {
    const body = (bindings: unknown) => ({ ref: { tenantId: 't', accountId: 'a', kind: 'session' }, sealed: SEALED, notAfter: 1, bindings, scope: {}, consenters: { kind: 'owner' } });
    const actual = [{ kind: 'session', allowedOrigins: ['https://shop.example:443'] }, { kind: 'session' }, { kind: 'session', allowedOrigins: [] }, { kind: 'session', allowedOrigins: 'https://shop.example' }, { kind: 'password', allowedOrigins: ['https://shop.example:443'] }].map((bindings) => planeSessionPutBody.safeParse(body(bindings)).success);
    expect(actual).toEqual([true, false, false, false, false]);
  });
});
