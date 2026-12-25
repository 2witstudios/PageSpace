import { beforeEach, describe, expect, it, vi } from 'vitest';
import { writeLogsToDatabase } from '@pagespace/lib/logging/logger-database';
import { AGENT_CALLER, clientKindOf, countCreated, countNotCreated, countRoute, signInKindOf } from '../conversation-use';

vi.mock('@pagespace/lib/logging/logger-database', () => ({ writeLogsToDatabase: vi.fn(async () => undefined) }));

const CHROME = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36';
const IPHONE_SAFARI = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1';
const IPHONE_APP = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148';
const ANDROID_APP = 'Mozilla/5.0 (Linux; Android 15; Pixel 9; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/130.0.0.0 Mobile Safari/537.36';

const written = () => vi.mocked(writeLogsToDatabase).mock.calls.flatMap(([rows]) => rows);

describe('conversation use', () => {
  beforeEach(() => { vi.mocked(writeLogsToDatabase).mockReset().mockResolvedValue(undefined); });

  it.each([
    [{ cookie: 'theme=dark; session=ps_sess_x' }, 'session-cookie'],
    [{ cookie: 'last_session=x' }, 'none'],
    [{ authorization: 'Bearer ps_sess_x' }, 'session-token'],
    [{ authorization: 'Bearer mcp_x' }, 'account-key'],
    [{ authorization: 'Bearer ps_at_x' }, 'oauth'],
    [{ authorization: 'Bearer something' }, 'other'],
    [{}, 'none'],
  ])('given the headers %j, should name the sign-in %s', (headers, kind) => {
    expect(signInKindOf(new Headers(headers as Record<string, string>))).toBe(kind);
  });

  it.each([
    [CHROME, 'browser'],
    [IPHONE_SAFARI, 'browser'],
    [IPHONE_APP, 'mobile-app'],
    [ANDROID_APP, 'mobile-app'],
    [`${CHROME} PageSpace/1.0.0 Electron/33.0.0`, 'desktop-app'],
    ['curl/8.0', 'script'],
    ['', 'none'],
  ])('given the user agent "%s", should name the client %s', (userAgent, kind) => {
    expect(clientKindOf(new Headers(userAgent === '' ? {} : { 'user-agent': userAgent }))).toBe(kind);
  });

  const request = () => new Request('https://app.example/api/ai/global/conv_secret/messages?cursor=secret', {
    method: 'POST', body: 'secret words', headers: { cookie: 'session=ps_sess_secret', 'user-agent': CHROME },
  });

  it('given a call, should count its answer and pass it on', async () => {
    const answer = new Response(null, { status: 403 });
    expect(await countRoute(request(), '/api/ai/global/[id]/messages', async () => answer)).toBe(answer);

    expect(written()).toHaveLength(1);
    expect(written()[0]).toMatchObject({
      context: { category: 'conversation_use', method: 'POST', endpoint: '/api/ai/global/[id]/messages' },
      metadata: { kind: 'route', signIn: 'session-cookie', client: 'browser', result: '403' },
    });
  });

  it('should write no id, credential or content', async () => {
    await countRoute(request(), '/api/ai/global/[id]/messages', async () => new Response('secret answer'));
    expect(JSON.stringify(written())).not.toContain('secret');
  });

  it('given a handler that throws, should count that and throw on', async () => {
    await expect(countRoute(request(), '/api/ai/global/[id]', async () => { throw new Error('broken'); })).rejects.toThrow('broken');
    expect(written()[0].metadata).toMatchObject({ result: 'threw' });
  });

  it('given a count that cannot be written, should still answer', async () => {
    vi.mocked(writeLogsToDatabase).mockRejectedValue(new Error('database down'));
    expect((await countRoute(request(), '/api/ai/global', async () => new Response('ok'))).status).toBe(200);
  });

  it('should count a new conversation, and one that could not be made, by where', () => {
    countCreated('agent-tool', AGENT_CALLER);
    countNotCreated('voice', AGENT_CALLER);
    expect(written().map(({ context, metadata }) => [context?.endpoint, metadata?.kind, metadata?.result])).toEqual([
      ['agent-tool', 'created', 'created'],
      ['voice', 'created', 'failed'],
    ]);
  });
});
