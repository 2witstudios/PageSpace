import { describe, it, expect, vi } from 'vitest';
import { createGitHubClient, GitHubApiError } from '../github-client';

const TOKEN = 'ghp_secret';

function clientFor(...responses: (Response | Error)[]) {
  const fetchImpl = vi.fn(async (_url: string, _init: RequestInit) => {
    const next = responses.shift();
    if (!next || next instanceof Error) throw next ?? new Error('no more responses');
    return next;
  });
  return { gh: createGitHubClient(TOKEN, fetchImpl as unknown as typeof fetch), fetchImpl };
}

const answer = (body: unknown, status = 200, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers });
const failure = (promise: Promise<unknown>) => promise.then(() => { throw new Error('expected a refusal'); }, (error: unknown) => error as GitHubApiError);

describe('createGitHubClient', () => {
  it('sends the token only to api.github.com, with the query and JSON body', async () => {
    const { gh, fetchImpl } = clientFor(answer({ ok: 1 }));
    expect(await gh.rest('POST', '/repos/o/r/issues', { query: { page: 2, skip: undefined, q: 'a b&c' }, body: { title: 't' } })).toEqual({ ok: 1 });
    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe('https://api.github.com/repos/o/r/issues?page=2&q=a+b%26c');
    expect(init).toMatchObject({ method: 'POST', body: '{"title":"t"}', headers: { Authorization: `Bearer ${TOKEN}` } });
  });

  it('answers null for an empty body', async () => {
    const { gh } = clientFor(new Response(null, { status: 204 }));
    expect(await gh.rest('POST', '/x')).toBeNull();
  });

  it('says what GitHub refused, and why', async () => {
    const { gh } = clientFor(answer({ message: 'Validation Failed', errors: [{ resource: 'Issue', field: 'title', code: 'missing_field' }, { message: 'nope' }] }, 422));
    const error = await failure(gh.rest('POST', '/x'));
    expect(error).toMatchObject({ status: 422, message: 'GitHub returned 422: Validation Failed: Issue title missing_field; nope' });
  });

  it('tells a revoked connection, a rate limit and a plain 403 apart', async () => {
    const { gh } = clientFor(
      answer({ message: 'Bad credentials' }, 401),
      answer({ message: 'API rate limit exceeded' }, 403, { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '1766577600' }),
      answer({ message: 'secondary' }, 403, { 'retry-after': '30' }),
      answer({ message: 'Resource not accessible' }, 403, { 'x-ratelimit-remaining': '9' }),
    );
    expect((await failure(gh.rest('GET', '/x'))).message).toContain('reconnect GitHub');
    expect((await failure(gh.rest('GET', '/x'))).message).toContain('It resets at 2025-12-24T12:00:00.000Z');
    expect((await failure(gh.rest('GET', '/x'))).message).toContain('Retry after 30 seconds');
    expect((await failure(gh.rest('GET', '/x'))).message).toBe('GitHub returned 403: Resource not accessible');
  });

  it('never calls a write that got no answer a failure, and never shows the token', async () => {
    const lost = new Error(`socket closed for ${TOKEN}`);
    const { gh } = clientFor(lost, lost, lost, lost);
    expect((await failure(gh.rest('GET', '/x'))).message).toBe('GitHub could not be reached. Try again.');
    expect((await failure(gh.rest('POST', '/x'))).message).toContain('may or may not have been made');
    expect((await failure(gh.graphql('query { viewer { login } }', {}))).message).toBe('GitHub could not be reached. Try again.');
    expect((await failure(gh.graphql('mutation { x }', {}))).message).toContain('may or may not have been made');
  });

  it('treats GraphQL errors as a refusal even with a 200', async () => {
    const { gh } = clientFor(answer({ data: null, errors: [{ message: 'Could not resolve to a Repository' }] }), answer({}));
    expect((await failure(gh.graphql('query', {}))).message).toBe('GitHub refused: Could not resolve to a Repository');
    expect(await failure(gh.graphql('query', {}))).toBeInstanceOf(GitHubApiError);
  });

  it('keeps the head or the tail of a long text, and says it was cut', async () => {
    const chunked = () => new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        for (const part of ['aaaa', 'bbbb', 'cccc']) controller.enqueue(new TextEncoder().encode(part));
        controller.close();
      },
    }));
    const { gh } = clientFor(chunked(), chunked(), chunked());
    expect(await gh.text('/x', { maxBytes: 6, keep: 'head' })).toEqual({ text: 'aaaabb', truncated: true });
    expect(await gh.text('/x', { maxBytes: 6, keep: 'tail' })).toEqual({ text: 'bbcccc', truncated: true });
    expect(await gh.text('/x', { maxBytes: 12, keep: 'tail' })).toEqual({ text: 'aaaabbbbcccc', truncated: false });
  });
});
