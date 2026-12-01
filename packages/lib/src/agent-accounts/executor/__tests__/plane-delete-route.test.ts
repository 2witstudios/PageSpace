/**
 * The plane's delete route never reads a failed tenant lookup as "nothing to erase" (ADR 0009, model-key cleanup):
 * a caller that keeps a reference to the material until the delete succeeds (`model_key_cleanup_refs`, the account
 * row) must not drop it during an outage of the plane's metadata store.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createHash, createHmac } from 'node:crypto';
import { createPlaneRequestHandler, type PlaneRequestHandlerDeps } from '../plane-http-adapter';
import { PLANE_ROUTES } from '../plane-wire';
import { PLANE_SIGNATURE_HEADER, signPlaneRequest } from '../plane-request-signature';
import type { DeleteInput, DeleteResult } from '../../store/store-adapter';

const SECRET = 'plane-service-secret-0123456789abcdef';
const hmac = (key: string, text: string) => createHmac('sha256', key).update(text).digest('hex');
const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const untouched = (): never => {
  throw new Error('a plane operation was reached');
};

type Lookup = Awaited<ReturnType<PlaneRequestHandlerDeps['provisioner']['lookupIdentity']>>;

let server: Server | null = null;

afterEach(async () => {
  if (server !== null) await new Promise<void>((resolve) => server!.close(() => resolve()));
  server = null;
});

async function planeWith(lookup: Lookup) {
  const deletes: DeleteInput[] = [];
  const deps: PlaneRequestHandlerDeps = {
    secret: SECRET,
    store: {
      put: untouched,
      revoke: untouched,
      delete: async (input: DeleteInput): Promise<DeleteResult> => {
        deletes.push(input);
        return { ok: true, removed: true, upstream: 'not_attempted' } as DeleteResult;
      },
      describe: untouched,
      rebind: untouched,
    },
    usage: { window: untouched },
    oauth: null,
    ssh: null,
    inference: null,
    browser: null,
    provisioner: { ensureTenant: untouched, identityOf: untouched, lookupIdentity: async () => lookup },
    executor: { execute: untouched } as unknown as PlaneRequestHandlerDeps['executor'],
    hmac,
    sha256,
    now: () => Date.now(),
  };
  server = createServer(createPlaneRequestHandler(deps));
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const remove = async () => {
    const bytes = new TextEncoder().encode(JSON.stringify({ ref: { tenantId: 'user:u1', accountId: 'acct_1', kind: 'api_key' } }));
    const header = signPlaneRequest({ method: 'POST', path: PLANE_ROUTES.delete, body: bytes, secret: SECRET, now: Date.now(), hmac, sha256 });
    const response = await fetch(`${base}${PLANE_ROUTES.delete}`, { method: 'POST', headers: { 'content-type': 'application/json', [PLANE_SIGNATURE_HEADER]: header }, body: bytes });
    return response.json();
  };
  return { remove, deletes };
}

describe('the plane delete route', () => {
  it('given the tenant lookup failing, should refuse as unavailable and never report the material gone', async () => {
    const plane = await planeWith('unavailable');
    expect([await plane.remove(), plane.deletes.length]).toEqual([{ ok: false, reason: 'store_unavailable' }, 0]);
  });

  it('given a tenant never provisioned, should answer removed: nothing of the account can be in the vault', async () => {
    const plane = await planeWith('absent');
    expect([await plane.remove(), plane.deletes.length]).toEqual([{ ok: true, removed: true, upstream: 'not_attempted' }, 0]);
  });

  it('given a provisioned tenant, should delete through the store under its manage identity', async () => {
    const plane = await planeWith({ projectId: 'proj_1', identityId: 'identity_1' });
    const answer = await plane.remove();
    expect({ answer, identity: plane.deletes[0]?.identity }).toEqual({
      answer: { ok: true, removed: true, upstream: 'not_attempted' },
      identity: { tenantId: 'user:u1', identityId: 'identity_1', channel: 'manage', blastRadius: 'tenant' },
    });
  });
});
