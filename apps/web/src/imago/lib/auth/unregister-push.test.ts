import { afterEach, describe, test } from 'vitest';
import { assert } from 'riteway/vitest';
import type { ApiClient, ApiRequestInit } from '@/imago/api/client';
import { registeredPushToken, setRegisteredPushToken } from '@/imago/lib/native/push-token';
import { PUSH_TOKENS_ENDPOINT, unregisterPushToken } from './unregister-push';

const recordingClient = (fail = false) => {
  const calls: { path: string; init?: ApiRequestInit }[] = [];
  const client: ApiClient = {
    apiFetch: async <T,>(path: string, init?: ApiRequestInit) => {
      calls.push({ path, init });
      if (fail) throw new Error('offline');
      return null as T;
    },
    apiStream: async () => new Response(null),
  };
  return { client, calls };
};

afterEach(() => setRegisteredPushToken(null));

describe('unregisterPushToken()', () => {
  test('a registered device', async () => {
    setRegisteredPushToken('apns-1');
    const { client, calls } = recordingClient();
    await unregisterPushToken(client);

    assert({
      given: 'a device whose push token was registered with the server',
      should: "DELETE it from web's push-token route without refreshing or leaving on a 401",
      actual: calls,
      expected: [{ path: '/api/notifications/push-tokens', init: { method: 'DELETE', json: { token: 'apns-1' }, onUnauthorized: 'fail' } }],
    });

    assert({
      given: 'an unregistered token',
      should: 'be forgotten',
      actual: registeredPushToken(),
      expected: null,
    });
  });

  test('no registered token', async () => {
    const { client, calls } = recordingClient();
    await unregisterPushToken(client);

    assert({
      given: 'a device with no push token (a browser, or push never granted)',
      should: 'send nothing',
      actual: calls,
      expected: [],
    });
  });

  test('a failed unregister', async () => {
    setRegisteredPushToken('apns-1');
    const { client } = recordingClient(true);
    let rejected = false;
    await unregisterPushToken(client).catch(() => {
      rejected = true;
    });

    assert({
      given: 'a DELETE that fails',
      should: 'reject (sign-out ignores it) and keep the token for a later attempt',
      actual: { rejected, token: registeredPushToken() },
      expected: { rejected: true, token: 'apns-1' },
    });
  });

  test('the endpoint', () => {
    assert({
      given: 'the push-token endpoint constant',
      should: "be web's root-relative route",
      actual: PUSH_TOKENS_ENDPOINT,
      expected: '/api/notifications/push-tokens',
    });
  });
});
