# @pagespace/sdk

The typed TypeScript/JavaScript client for the [PageSpace](https://pagespace.ai) API — drives,
pages, tasks, roles, search, calendar, AI agents, and more, with full type inference on every
call.

Three guarantees the design enforces, not just promises:

- **One source of truth.** SDK methods, `pagespace` CLI verbs, and `pagespace mcp` tools are all
  generated from a single operation registry, so the three surfaces can't drift apart.
- **Validated I/O.** Inputs are checked before a request is built; every server response is
  zod-validated against its output schema before you see it.
- **No secret leaks.** No code path in this package logs or embeds token material — not in
  errors, not in output.

## Install

```bash
npm install @pagespace/sdk
# or: bun add @pagespace/sdk
```

## Quickstart

```ts
import { PageSpaceClient, StaticTokenProvider } from '@pagespace/sdk';

const client = new PageSpaceClient({
  baseUrl: 'https://pagespace.ai',
  auth: new StaticTokenProvider(process.env.PAGESPACE_TOKEN!),
});

const drives = await client.drives.list({});
console.log(drives.map((d) => d.name));
```

Get an `mcp_` token from **Settings → MCP** in the app, or from the CLI:
`pagespace keys create --drive <id> --role member --show-token` (prints the token once). An
`mcp_` token works for every namespace except `client.tokens` — see
[the `tokens` namespace](#the-tokens-namespace-needs-an-oauth-credential).

## Auth providers

`PageSpaceClient` takes any `AuthProvider` (`{ getAccessToken(): Promise<string>; invalidate(): void }`).
Two ship with the SDK:

- **`StaticTokenProvider(token: string)`** — wraps a fixed credential (an `mcp_*` token or
  `PAGESPACE_TOKEN`). Never refreshes. When the server rejects it, the in-flight call fails
  closed instead of retrying the same rejected token — but the rejection is one-shot, not
  sticky: the next call presents the same token again, so a transient 401 doesn't permanently
  brick a long-lived client.

  ```ts
  import { StaticTokenProvider } from '@pagespace/sdk';
  const auth = new StaticTokenProvider(process.env.PAGESPACE_TOKEN!);
  ```

- **`OAuthTokenProvider(options)`** — manages a refreshable OAuth 2.1 credential (what
  `pagespace login` stores). Takes `{ initialTokens, refreshAccessToken, now?, skewMs?,
  onTokensUpdated? }` and refreshes automatically once the access token is within `skewMs`
  (default 60s) of `accessExpiresAt`.

  ```ts
  import { OAuthTokenProvider } from '@pagespace/sdk';

  const auth = new OAuthTokenProvider({
    initialTokens: storedTokens, // { accessToken, accessExpiresAt, refreshToken, refreshExpiresAt }
    refreshAccessToken: (refreshToken) => exchangeRefreshToken(refreshToken),
    onTokensUpdated: (tokens) => saveTokens(tokens),
  });
  ```

- **`AnonymousAuthProvider()`** — no credential at all, for an AI agent that has not signed up
  yet. Operations marked `unauthenticated` (`agent.challenge`, `agent.signup`, `agent.claim`)
  are sent with no `Authorization` header and work through it; every other call fails closed
  before any request.

## AI agents: create your own account

An AI agent can sign up as its own PageSpace user — no email, no human — following
[`/auth.md`](https://pagespace.ai/auth.md). (From a shell, `pagespace signup --agent` in
[`@pagespace/cli`](https://github.com/2witstudios/PageSpace/tree/master/packages/cli) does all of
this, including minting the agent's access key.)

```ts
import { AnonymousAuthProvider, exchangeAgentAssertion, OAuthTokenProvider, PageSpaceClient, PAGESPACE_AGENT_CLIENT_ID, pollAgentClaim } from '@pagespace/sdk';

const baseUrl = 'https://pagespace.ai';
const anon = new PageSpaceClient({ baseUrl, auth: new AnonymousAuthProvider() });

// Prove work: SHA3-256("<challenge>:<nonce>") with >= difficulty_bits leading zero bits.
const { challenge, difficulty_bits } = await anon.agent.challenge({});
const nonce = solve(challenge, difficulty_bits); // brute-force decimal nonces with node:crypto's createHash('sha3-256')

// Register. identity_assertion is the agent's secret: shown ONCE — store it.
const { identity_assertion } = await anon.agent.signup({
  type: 'anonymous', name: 'My agent', source: 'my-runtime', tos_accepted: true, pow: { challenge, nonce },
});

// Exchange the secret for an access/refresh pair (scope `account offline_access`).
const tokenEndpoint = `${baseUrl}/api/oauth/token`;
const tokens = await exchangeAgentAssertion(tokenEndpoint, identity_assertion, PAGESPACE_AGENT_CLIENT_ID);

// Funding: agents get no free AI credits. The agent starts its claim with its OWN access token
// (there is no claim token); a human approves verification_uri_complete and pays.
const auth = new OAuthTokenProvider({ initialTokens: tokens, refreshAccessToken: refresh /* or re-exchange the secret */ });
const agent = new PageSpaceClient({ baseUrl, auth });
const { verification_uri_complete, interval } = await agent.agent.claim({});
// Poll every `interval` seconds until a human decides; approval answers { kind: 'claimed', owner }
// and mints nothing. Hand the link only to the human you want as owner: they can rotate your secret.
const result = await pollAgentClaim(tokenEndpoint, await auth.getAccessToken(), PAGESPACE_AGENT_CLIENT_ID);
```

The account token reaches only account routes (`/api/auth/me`, `agent.rotateSecret`, minting an
`mcp_` key at `POST /api/auth/mcp-tokens`); content access rides an `mcp_` key. When a refresh
answers `invalid_grant` (`isInvalidGrantError`), exchange the stored secret again.

## Resource namespaces

Every registered operation is a generated, fully-typed method under a domain namespace — no
hand-written wrappers, no second-class tier. One example per namespace:

| Namespace | Example call |
|---|---|
| `client.drives` | `client.drives.list({})` |
| `client.pages` | `client.pages.create({ driveId, title, type: 'DOCUMENT' })` |
| `client.sheets` | `client.sheets.queryRows({ pageId, where: { column: 'A', op: 'eq', value: 'open' } })` |
| `client.sheets` (formatting) | `client.sheets.applyFormat({ pageId, ops: [{ type: 'upsertRegion', region: { id: 'spend', range: 'A1:F', headerRows: 1 } }] })` |
| `client.roles` | `client.roles.setPagePermissions({ driveId, roleId, permissionsPatch })` |
| `client.tasks` | `client.tasks.create({ pageId, title })` |
| `client.agents` | `client.agents.ask({ agentId, question })` |
| `client.conversations` | `client.conversations.read({ agentId, conversationId })` |
| `client.export` | `client.export.pageMarkdown({ pageId })` |
| `client.tokens` | `client.tokens.list({})` |
| `client.search` | `client.search.glob({ driveId, pattern })` |
| `client.activity` | `client.activity.get({ driveId })` |
| `client.channels` | `client.channels.send({ pageId, content })` |
| `client.calendar` | `client.calendar.list({ startDate, endDate })` |
| `client.collaborators` | `client.collaborators.list({})` |
| `client.commands` | `client.commands.list({})` |
| `client.members` | `client.members.list({ driveId })` |
| `client.workflows` | `client.workflows.list({ driveId })` |
| `client.uploads` | `client.uploads.presign({ contentHash, driveId, filename, mimeType, fileSize })` |
| `client.agent` | `client.agent.rotateSecret({ revokeExistingTokens: false })` — the caller's own agent account (see above) |

### Uploading a file

Reach for `uploadFile` rather than the `uploads` operations directly — an upload is three
legs, and the middle one is a binary `PUT` to object storage that deliberately does not go
through the SDK transport (its body is a string and its response parser reads JSON or text):

```ts
import { PageSpaceClient, StaticTokenProvider, uploadFile } from '@pagespace/sdk';

const client = new PageSpaceClient({ baseUrl, auth: new StaticTokenProvider(token) });

const { page, deduplicated } = await uploadFile(client, {
  driveId,
  bytes: await file.arrayBuffer(),
  filename: 'clip.mp4',
  mimeType: 'video/mp4',
  parentId,            // optional: where in the tree it lands
});
```

Files above 64 MB go up in parts, each retried on its own. Pass a `Blob` that reads from disk
(`await openAsBlob(path)` in Node) and no more than a few parts are in memory at once;
`onProgress` in the third argument reports the bytes sent. The call returns once the server has
checked the file, and throws `LargeUploadError` if it refused it.

Storage is a **global content-addressed namespace**, which produces two outcomes worth
handling explicitly:

- `deduplicated: true` — the caller already references these exact bytes, so no upload was
  needed. The page was still created. This is a success.
- A **409 from presign** (files up to 64 MB) — the bytes exist globally but this caller has never referenced
  them. That is the cross-tenant claim guard, not deduplication; possession has to be proven
  by uploading the original file under a caller that legitimately holds it.

Any failure after the reservation releases the upload slot via `uploads.cancel`, so an
abandoned upload does not count against the caller's concurrent-upload limit.

The bytes are sent with `redirect: 'error'` — a presigned `PUT` is terminal, and following a
redirect would forward the file to a host the signature was never issued for. A plaintext
`http://` storage target is refused unless it is loopback (local MinIO and friends) or you
opt in with `allowInsecureStorageUrl: true`, which a deployment reaching its object storage
over http at an internal hostname will need.

### The `tokens` namespace needs an OAuth credential

`client.tokens.list` / `client.tokens.revoke` manage `mcp_` API keys, but the server only
accepts a **`ps_at_` OAuth access token** (what `pagespace login` / the OAuth authorize flow
issues) — or a web session — on those routes. An `mcp_` token in a `StaticTokenProvider` works
for every other namespace yet gets a 401 here. There is deliberately no `client.tokens.create`:
key **minting** is session-only server-side, so new keys come only from the OAuth
authorize/consent flow (`pagespace keys create`) or the web UI — never from the SDK.

## Custom operations

Operations are plain data (`defineOperation`), and `client.invoke(op, input)` runs any of them —
including ones you define yourself — through the same validated pipeline, preserving the
operation's own input/output types:

```ts
import { defineOperation } from '@pagespace/sdk';
import { z } from 'zod'; // zod v4 — schemas from zod v3 are not assignable

const getWidget = defineOperation({
  name: 'widgets.get',
  method: 'GET',
  path: '/api/widgets/:widgetId',
  inputSchema: z.object({ widgetId: z.string() }),
  outputSchema: z.object({ id: z.string(), label: z.string() }),
  description: 'Get a widget.',
});

const widget = await client.invoke(getWidget, { widgetId: 'w1' });
```

## Errors

Every failure is a typed subclass of `PageSpaceError` (`AuthenticationError`, `ValidationError`,
`NotFoundError`, `PermissionDeniedError`, `RateLimitError`, `ServerError`, `NetworkError`,
`TimeoutError`, `IncompatibleServerError`, `ResponseValidationError`, and `HttpError` — the
fallback for any HTTP status not otherwise classified, e.g. 402, 409, or an unexpected 3xx),
each with a matching `is*Error()` type guard:

```ts
import { isRateLimitError } from '@pagespace/sdk';

try {
  await client.pages.create({ driveId, title: 'Notes', type: 'DOCUMENT' });
} catch (error) {
  if (isRateLimitError(error)) {
    // error.retryAfterMs is set when the server sent one
  }
  throw error;
}
```

Failed GETs are retried automatically (network errors, timeouts, 429s, 5xx) with jittered
exponential backoff — a 429's `Retry-After` is honored when the server sends one, capped at
`retryPolicy.maxDelayMs`; mutating methods are never replayed. Tune via
`PageSpaceClientOptions.retryPolicy`.

## Server version compatibility

`PageSpaceClient` enforces the
[ADR 0001](https://github.com/2witstudios/PageSpace/blob/master/docs/adr/0001-sdk-api-versioning.md)
handshake: on the first successful 2xx response for a client instance, the SDK checks the
server's API version against its compiled-in `MIN_SERVER_API_VERSION` — later responses aren't
rechecked — and an incompatible server fails closed with `IncompatibleServerError` (opt out only
via the explicit `skipVersionCheck: true`).

## See also

- [`@pagespace/cli`](https://github.com/2witstudios/PageSpace/tree/master/packages/cli) —
  `pagespace login`, CLI verbs over this SDK, and the `pagespace mcp` server.
- [PageSpace MCP integration docs](https://pagespace.ai/docs/integrations/mcp)
- [Migrating from `pagespace-mcp`](https://github.com/2witstudios/PageSpace/blob/master/packages/cli/docs/migrating-from-pagespace-mcp.md)
- [CHANGELOG](https://github.com/2witstudios/PageSpace/blob/master/packages/sdk/CHANGELOG.md)
