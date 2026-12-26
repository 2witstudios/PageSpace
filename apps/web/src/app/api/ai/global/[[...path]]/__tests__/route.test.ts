import { describe, expect, it } from 'vitest';
import { toErrorCause } from '@/lib/ai/shared/toErrorCause';
import * as route from '../route';

describe('/api/ai/global and everything below it', () => {
  it.each(['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] as const)('tells an outdated client to reload on %s, signed in or not', async (method) => {
    // Called with no request at all: there is nothing it could check or read.
    const response = route[method]();
    expect(response.status).toBe(410);
    const body = await response.json();
    expect(body).toEqual({ error: 'PageSpace has been updated. Reload to continue.', code: 'client_outdated' });
    expect(toErrorCause(response.status, body).code).toBe('client_outdated');
  });
});
