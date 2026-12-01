/**
 * The plane's put route and a model key's cleanup fence (ADR 0009): a put that names the fence is admitted only while
 * the account's cleanup ref is open, through the store's under-the-lock admit hook; with no ref store wired it is
 * refused; a put that names no fence (every other account kind) carries no hook at all.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createHash, createHmac } from 'node:crypto';
import { createPlaneRequestHandler, type PlaneRequestHandlerDeps } from '../plane-http-adapter';
import { PLANE_ROUTES } from '../plane-wire';
import { PLANE_SIGNATURE_HEADER, signPlaneRequest } from '../plane-request-signature';
import type { PutInput, PutResult } from '../../store/store-adapter';
import { admitFirstWrite } from '../../store/admit-first-write';

const SECRET = 'plane-service-secret-0123456789abcdef';
const hmac = (key: string, text: string) => createHmac('sha256', key).update(text).digest('hex');
const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const untouched = (): never => {
  throw new Error('a plane operation was reached');
};

let server: Server | null = null;

afterEach(async () => {
  if (server !== null) await new Promise<void>((resolve) => server!.close(() => resolve()));
  server = null;
});

async function planeWith(modelKeyCleanup: PlaneRequestHandlerDeps['modelKeyCleanup'], { tenant = true }: { readonly tenant?: boolean } = {}) {
  const admitted: Array<boolean | 'no hook'> = [];
  const deps: PlaneRequestHandlerDeps = {
    secret: SECRET,
    store: {
      put: async (input: PutInput): Promise<PutResult> => {
        if (input.admitFirstWrite === undefined) {
          admitted.push('no hook');
          return { ok: true, version: 1 } as PutResult;
        }
        // As the real store decides it: a check that throws is an outage, not a fence.
        const admission = await admitFirstWrite(input.admitFirstWrite);
        admitted.push(admission.admitted);
        return (admission.admitted ? { ok: true, version: 1 } : { ok: false, reason: admission.reason }) as PutResult;
      },
      revoke: untouched,
      delete: untouched,
      describe: untouched,
      rebind: untouched,
    },
    usage: { window: untouched },
    oauth: null,
    ssh: null,
    inference: null,
    browser: null,
    provisioner: { ensureTenant: async () => (tenant ? { projectId: 'proj_1', identityId: 'identity_1' } : null), identityOf: untouched, lookupIdentity: untouched },
    ...(modelKeyCleanup === undefined ? {} : { modelKeyCleanup }),
    executor: { execute: untouched } as unknown as PlaneRequestHandlerDeps['executor'],
    hmac,
    sha256,
    now: () => Date.now(),
  };
  server = createServer(createPlaneRequestHandler(deps));
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const put = async (fence: boolean) => {
    const body = {
      ref: { tenantId: 'user:u1', accountId: 'acct_1', kind: 'api_key' },
      material: { kind: 'api_key', material: { value: 'sk-or-v1-synthetic', placement: { in: 'header', name: 'Authorization' } } },
      bindings: {},
      scope: {},
      consenters: { kind: 'owner' },
      ...(fence ? { fence: 'model_key_cleanup_ref' } : {}),
    };
    const bytes = new TextEncoder().encode(JSON.stringify(body));
    const header = signPlaneRequest({ method: 'POST', path: PLANE_ROUTES.put, body: bytes, secret: SECRET, now: Date.now(), hmac, sha256 });
    const response = await fetch(`${base}${PLANE_ROUTES.put}`, { method: 'POST', headers: { 'content-type': 'application/json', [PLANE_SIGNATURE_HEADER]: header }, body: bytes });
    return response.json();
  };
  return { put, admitted };
}

describe('the plane put route and the model-key cleanup fence', () => {
  it('given a fenced put, should admit it only while the account\'s cleanup ref is open', async () => {
    let open = true;
    const asked: string[] = [];
    const plane = await planeWith({ admitsWrite: async (accountId) => (asked.push(accountId), open) });
    const whileOpen = await plane.put(true);
    open = false;
    const afterFence = await plane.put(true);
    expect({ whileOpen, afterFence, admitted: plane.admitted, asked }).toEqual({
      whileOpen: { ok: true, version: 1 },
      afterFence: { ok: false, reason: 'fenced' },
      admitted: [true, false],
      asked: ['acct_1', 'acct_1'],
    });
  });

  it('given a fenced put with no cleanup ref store wired, should refuse it rather than write it unfenced', async () => {
    const plane = await planeWith(undefined);
    expect([await plane.put(true), plane.admitted]).toEqual([{ ok: false, reason: 'fenced' }, [false]]);
  });

  it('given the fence check failing with permission denied (the plane role lacked its grant), should answer store_unavailable and log the route, reason and database error, never the key', async () => {
    const written: string[] = [];
    const spy = vi.spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => {
      written.push(String(chunk));
      return true;
    });
    try {
      const denied = Object.assign(new Error('permission denied for table model_key_cleanup_refs'), { name: 'error', code: '42501' });
      const plane = await planeWith({ admitsWrite: async () => Promise.reject(denied) });
      const answer = await plane.put(true);
      const log = written.join('');
      expect({
        answer,
        fenceLogged: log.includes('fence_check_failed') && log.includes('42501') && log.includes('permission denied for table model_key_cleanup_refs') && log.includes('acct_1'),
        refusalLogged: log.includes('put_refused') && log.includes('store_unavailable'),
        keyLogged: log.includes('sk-or-v1-synthetic'),
      }).toEqual({ answer: { ok: false, reason: 'store_unavailable' }, fenceLogged: true, refusalLogged: true, keyLogged: false });
    } finally {
      spy.mockRestore();
    }
  });

  it('given fence checks failing without a database error, should log the error class (and a non-SQL code) but no message', async () => {
    const written: string[] = [];
    const spy = vi.spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => {
      written.push(String(chunk));
      return true;
    });
    try {
      const failures: unknown[] = [Object.assign(new Error('socket hang up sk-or-v1-synthetic'), { code: 'ECONNRESET' }), new TypeError('no code here'), 'thrown string'];
      const plane = await planeWith({ admitsWrite: async () => Promise.reject(failures.shift()) });
      const answers = [await plane.put(true), await plane.put(true), await plane.put(true)];
      const lines = written.filter((line) => line.includes('fence_check_failed')).map((line) => JSON.parse(line.slice(line.indexOf('{'))) as Record<string, unknown>);
      expect({ answers, lines: lines.map(({ error, code, message }) => ({ error, code, message })) }).toEqual({
        answers: [0, 1, 2].map(() => ({ ok: false, reason: 'store_unavailable' })),
        lines: [
          { error: 'Error', code: 'ECONNRESET', message: undefined },
          { error: 'TypeError', code: undefined, message: undefined },
          { error: 'unknown', code: undefined, message: undefined },
        ],
      });
    } finally {
      spy.mockRestore();
    }
  });

  it('given no tenant for the put, should answer store_unavailable and log it', async () => {
    const written: string[] = [];
    const spy = vi.spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => {
      written.push(String(chunk));
      return true;
    });
    try {
      const plane = await planeWith({ admitsWrite: async () => true }, { tenant: false });
      expect({ answer: await plane.put(true), logged: written.some((line) => line.includes('put_refused') && line.includes('tenant_unavailable')) }).toEqual({ answer: { ok: false, reason: 'store_unavailable' }, logged: true });
    } finally {
      spy.mockRestore();
    }
  });

  it('given a put that names no fence (any other account kind), should pass no admit hook', async () => {
    const plane = await planeWith({ admitsWrite: async () => false });
    expect([await plane.put(false), plane.admitted]).toEqual([{ ok: true, version: 1 }, ['no hook']]);
  });
});
