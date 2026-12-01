/**
 * `admitFirstWrite` — a model key's fenced first write (ADR 0009) is admitted only while its cleanup ref is open.
 * In production the plane's role had no privilege on `model_key_cleanup_refs`: the fence check threw "permission
 * denied", the store took the throw for a fence, and web told the person "Another change to your key is in
 * progress" on every save. A check that FAILS is an outage (`store_unavailable`), never a fence.
 */
import { describe, expect, it } from 'vitest';
import { admitFirstWrite } from '../admit-first-write';

describe('admitFirstWrite', () => {
  it('given no fence on the write, should admit it', async () => {
    expect(await admitFirstWrite(undefined)).toEqual({ admitted: true });
  });

  it('given an open cleanup ref, should admit it; a fenced one should be refused as fenced', async () => {
    expect([await admitFirstWrite(async () => true), await admitFirstWrite(async () => false)]).toEqual([{ admitted: true }, { admitted: false, reason: 'fenced' }]);
  });

  it('given the fence check failing (permission denied on model_key_cleanup_refs), should refuse as store_unavailable, not fenced', async () => {
    const denied = Object.assign(new Error('permission denied for table model_key_cleanup_refs'), { code: '42501' });
    expect(await admitFirstWrite(async () => Promise.reject(denied))).toEqual({ admitted: false, reason: 'store_unavailable' });
  });
});
