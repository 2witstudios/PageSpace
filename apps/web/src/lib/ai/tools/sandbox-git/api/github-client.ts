/**
 * The GitHub HTTP client behind the API-only gh_* tools (#3320). It talks to
 * api.github.com from the web server with the person's connected-account token,
 * so these tools need no sandbox.
 *
 * The host is a constant and paths are built by the operations from validated
 * parts, so no input chooses where the token goes. `fetch` drops the
 * Authorization header when GitHub redirects to another host (log downloads).
 */

const API_ROOT = 'https://api.github.com';
const TIMEOUT_MS = 60_000;
const MAX_JSON_BYTES = 20 * 1024 * 1024;

const JSON_ACCEPT = 'application/vnd.github+json';

export type HttpMethod = 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';
export type QueryParams = Record<string, string | number | undefined>;

export interface GitHubClient {
  /** A REST call. Resolves to the parsed body, or null when GitHub sent none. */
  rest: <T>(method: HttpMethod, path: string, options?: { query?: QueryParams; body?: unknown }) => Promise<T>;
  /** A text download, bounded: the first `maxBytes` of it, or the last. */
  text: (path: string, options: { accept?: string; maxBytes: number; keep: 'head' | 'tail' }) => Promise<{ text: string; truncated: boolean }>;
  graphql: <T>(query: string, variables: Record<string, unknown>) => Promise<T>;
}

/** GitHub refused the call, or could not be reached. The message is safe to show and never holds the token. */
export class GitHubApiError extends Error {
  constructor(
    message: string,
    /** The HTTP status; null when GitHub never answered, or answered a GraphQL call with errors. */
    readonly status: number | null = null,
  ) {
    super(message);
    this.name = 'GitHubApiError';
  }
}

function describeErrors(errors: unknown): string {
  if (!Array.isArray(errors)) return '';
  return errors
    .map((error: unknown) => {
      if (typeof error === 'string') return error;
      const { message, resource, field, code } = (error ?? {}) as Record<string, unknown>;
      return typeof message === 'string' ? message : [resource, field, code].filter((part) => typeof part === 'string').join(' ');
    })
    .filter(Boolean)
    .join('; ');
}

/** Turn a failed response into words the agent can act on. */
async function refusalFrom(response: Response): Promise<GitHubApiError> {
  const { status, headers } = response;
  const { text } = await readBounded(response, 64 * 1024, 'head');
  let message = '';
  try {
    const body = JSON.parse(text) as { message?: unknown; errors?: unknown };
    message = [typeof body.message === 'string' ? body.message : '', describeErrors(body.errors)].filter(Boolean).join(': ');
  } catch {
    // Not JSON (a proxy's error page): the status says enough.
  }
  if (status === 401) {
    return new GitHubApiError('GitHub rejected the connected account. Ask the person to reconnect GitHub in Settings → Integrations.', status);
  }
  const retryAfter = headers.get('retry-after');
  if (status === 429 || (status === 403 && (retryAfter !== null || headers.get('x-ratelimit-remaining') === '0'))) {
    const reset = Number(headers.get('x-ratelimit-reset'));
    const when = retryAfter ? ` Retry after ${retryAfter} seconds.` : reset > 0 ? ` It resets at ${new Date(reset * 1000).toISOString()}.` : '';
    return new GitHubApiError(`GitHub's rate limit for the connected account is used up.${when}`, status);
  }
  return new GitHubApiError(`GitHub returned ${status}${message ? `: ${message}` : ''}`, status);
}

/** Read a body without ever holding more than about `maxBytes` of it. */
async function readBounded(response: Response, maxBytes: number, keep: 'head' | 'tail'): Promise<{ text: string; truncated: boolean }> {
  if (!response.body) return { text: '', truncated: false };
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let held = 0;
  let truncated = false;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    held += value.byteLength;
    if (held <= maxBytes) continue;
    if (keep === 'head') {
      truncated = true;
      await reader.cancel();
      break;
    }
    while (chunks.length > 1 && held - chunks[0].byteLength >= maxBytes) {
      held -= chunks[0].byteLength;
      chunks.shift();
      truncated = true;
    }
  }
  let bytes = Buffer.concat(chunks);
  if (bytes.byteLength > maxBytes) {
    truncated = true;
    bytes = keep === 'head' ? bytes.subarray(0, maxBytes) : bytes.subarray(bytes.byteLength - maxBytes);
  }
  return { text: bytes.toString('utf8'), truncated };
}

export function createGitHubClient(token: string, fetchImpl: typeof fetch = fetch): GitHubClient {
  const send = async <T>(
    method: HttpMethod,
    url: string,
    { accept = JSON_ACCEPT, body, writes = method !== 'GET' }: { accept?: string; body?: unknown; writes?: boolean },
    read: (response: Response) => Promise<T>,
  ): Promise<T> => {
    try {
      const response = await fetchImpl(url, {
        method,
        headers: {
          Accept: accept,
          Authorization: `Bearer ${token}`,
          'User-Agent': 'PageSpace',
          'X-GitHub-Api-Version': '2022-11-28',
          ...(body !== undefined && { 'Content-Type': 'application/json' }),
        },
        ...(body !== undefined && { body: JSON.stringify(body) }),
        cache: 'no-store',
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      if (!response.ok) throw await refusalFrom(response);
      return await read(response);
    } catch (error) {
      if (error instanceof GitHubApiError) throw error;
      // A lost answer to a write is not a failed write.
      throw new GitHubApiError(
        writes
          ? 'GitHub did not answer, so the change may or may not have been made. Check on GitHub before repeating it.'
          : 'GitHub could not be reached. Try again.',
      );
    }
  };

  const readJson = async <T>(response: Response): Promise<T> => {
    const { text, truncated } = await readBounded(response, MAX_JSON_BYTES, 'head');
    if (truncated) throw new GitHubApiError('GitHub sent a larger answer than this tool can read. Ask for less at once.', response.status);
    return (text ? JSON.parse(text) : null) as T;
  };

  return {
    rest: <T>(method: HttpMethod, path: string, { query, body }: { query?: QueryParams; body?: unknown } = {}) => {
      const url = new URL(API_ROOT + path);
      for (const [key, value] of Object.entries(query ?? {})) {
        if (value !== undefined) url.searchParams.set(key, String(value));
      }
      return send(method, url.toString(), { body }, readJson<T>);
    },
    text: (path, { accept, maxBytes, keep }) =>
      send('GET', API_ROOT + path, { accept }, (response) => readBounded(response, maxBytes, keep)),
    graphql: async <T>(query: string, variables: Record<string, unknown>) => {
      const result = await send(
        'POST',
        `${API_ROOT}/graphql`,
        { body: { query, variables }, writes: query.startsWith('mutation') },
        readJson<{ data?: T | null; errors?: unknown }>,
      );
      const refused = describeErrors(result?.errors);
      if (refused) throw new GitHubApiError(`GitHub refused: ${refused}`);
      if (!result?.data) throw new GitHubApiError('GitHub sent an empty answer. Try again.');
      return result.data;
    },
  };
}
