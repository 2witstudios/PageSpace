# PageSpace Scripts

This directory contains utility scripts for code quality, security, and maintenance tasks.

## agent-quality-metrics.ts

**Purpose:** Measure how well PageSpace agents use what they have, so a change (new skills, harness fixes, prompt changes) can be compared before and after.

**Usage:**
```bash
# Live: every agent the key can reach, plus the global assistant with an all-drives key
PAGESPACE_TOKEN=mcp_... PAGESPACE_HOST=https://pagespace.ai \
  bun scripts/agent-quality-metrics.ts --since 2026-12-01 --out reports/before
# Saved transcripts (this tool's --save-transcripts output, or conversations.read dumps with an _agent summary)
bun scripts/agent-quality-metrics.ts --from-dir path/to/convos --out reports/baseline
# After: adds a change-vs-baseline table
PAGESPACE_TOKEN=mcp_... bun scripts/agent-quality-metrics.ts --since 2026-12-15 --baseline reports/before/report.json --out reports/after
```

**Output:** `report.json` (every rate and count, overall / per model / per agent / per source, plus one row per conversation) and `report.md` (the same as tables, conversation ids to read for each failure, and the definition of every metric).

**Metrics:** tool error rate, execute_tool without a prior tool_search select, empty-arg calls, identical-retry streaks, capability denial while the tool is present, claim without a write, write before read, duplicate create_page, user-correction rate, load_skill rate, and capability gap → built vs gave up. Logic and tests: `lib/agent-quality-metrics/`, `__tests__/agent-quality-metrics.test.ts`.

## conversation-report.ts

Counts of assistant conversations, and of the Home drives and Imago pages they belong with. It runs in one READ ONLY transaction and prints counts only.

```bash
bun scripts/conversation-report.ts
bun scripts/conversation-report.ts --ids <count> --limit 20   # the ids behind one count
```

## conversation-use.ts

Daily counts of the assistant conversation routes, and of new assistant conversations: UTC day, route or place, how the caller signed in, kind of client, result. apps/web writes one `system_logs` row for each (category `conversation_use`, kept 30 days), with no ids and no content.

```bash
bun scripts/conversation-use.ts --days 7
```

## check-fetch-auth.js

**Purpose:** AST-based scanner to detect unauthenticated `fetch()` calls in client-side code.

**What it does:**
- Parses TypeScript/JavaScript files using Abstract Syntax Tree (AST) analysis
- Identifies all `fetch()` calls in client-side code
- Checks if they should be using `fetchWithAuth()` for CSRF-protected endpoints
- Excludes known exceptions (auth flows, server-side code, external APIs)

**Usage:**
```bash
bun run check:fetch
```

**Exit codes:**
- `0` - All client-side fetch calls are properly authenticated
- `1` - Found violations (unauthenticated fetch calls that should use fetchWithAuth)

**What gets scanned:**
- `apps/web/src/components`
- `apps/web/src/hooks`
- `apps/web/src/stores`
- `apps/web/src/lib/editor`
- `apps/web/src/app/(dashboard)`

**What gets excluded:**
- Server-side API routes (`/app/api/`)
- Server middleware
- The `auth-fetch.ts` implementation itself
- Internal service calls (`socket-utils.ts`)
- External API calls (`model-capabilities.ts`)

**Expected auth flow files:**
These files are allowed to use native `fetch()` for auth endpoints:
- `use-auth.ts` - Login/signup flows
- `auth-store.ts` - Auth state management
- `use-token-refresh.ts` - Token refresh logic
- `socketStore.ts` - Socket reconnection
- `signin/page.tsx` - Sign-in page
- `signup/page.tsx` - Sign-up page

**Expected auth endpoints:**
These endpoints don't require CSRF protection:
- `/api/auth/login`
- `/api/auth/signup`
- `/api/auth/refresh`
- `/api/auth/me`
- `/api/auth/google/signin`
- `/api/auth/google/callback`

**Output example:**
```
🔍 Scanning for unauthenticated fetch calls...

📊 Results:

Total files found: 187
Files scanned: 187
Authenticated wrapper usage: 113
Auth flow fetch calls: 4
Potential violations: 0

✅ Auth Flow Calls (expected to use native fetch):

  /path/to/use-auth.ts:68 - /api/auth/login (auth endpoint)
  /path/to/use-token-refresh.ts:61 - /api/auth/refresh (auth endpoint)
  /path/to/auth-store.ts:229 - /api/auth/me (auth endpoint)
  /path/to/socketStore.ts:95 - /api/auth/refresh (auth endpoint)

✅ All client-side fetch calls are properly authenticated!

Found 113 uses of fetchWithAuth/post/patch/del
```

**When to run:**
- Before committing changes to client-side code
- In CI/CD pipeline to prevent regressions
- After adding new API endpoints
- During security audits

**Integration with CI:**
Add to your CI pipeline:
```yaml
- name: Check for unauthenticated fetch calls
  run: bun run check:fetch
```

This will fail the build if any violations are detected.
