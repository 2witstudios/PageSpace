# PageSpace Codebase Guidelines

## 0. AGENTS AND WORKTREES: ALWAYS `pu spawn`

**Code changes are made by an agent that `pu spawn` started in its own `pu` worktree. No other way.**

> **Exception — Claude Code cloud sessions (`CLAUDE_CODE_REMOTE=true`).** A cloud session (claude.ai/code) runs in its own VM on its own clone and branch, and `pu` isn't available there. If `CLAUDE_CODE_REMOTE=true`, the session itself is the isolated worktree: edit, test and commit directly on the session's branch. Ignore the `pu spawn` / `pu send` / `pu status` instructions and the "main checkout never edits" rule in §0. Still never use `git worktree add` or Claude Code worktrees (`EnterWorktree`, `isolation: "worktree"`, `.claude/worktrees/`). Every other rule in this file still applies (bun only, migrations, permissions, etc.). Without `CLAUDE_CODE_REMOTE`, §0 applies exactly as written.

### 0.1. Only `pu` worktrees, and only from inside them

> "never spawn claude worktrees always spawn pu worktrees, i never fucking want to see an agent spawned in main working in a worktree directly again"

- **An agent in the main checkout** (`/Users/jono/production/PageSpace`) reads, answers and spawns. It never edits files: not in the main checkout, and not in a worktree by reaching into it from outside. The main checkout stays on `master`, clean.
- **For any code change, spawn the agent that will make it:** `pu spawn '<task>' --name <task> --base origin/master`. It works in its own `.pu/worktrees/<wt-id>`.
- **An agent `pu` started in a worktree** works in that worktree only.
- **No other kind of worktree.** No `git worktree add`, no Claude Code worktrees (`EnterWorktree`, `isolation: "worktree"`, `.claude/worktrees/`), no `.worktrees/`. `pu` doesn't track them, so the person can't see them in `pu status`, `pu watch` or `pu diff`.

### 0.2. "Spawn an agent to do X": pass X on verbatim

> "if i just say spawn an agent to do something, I literally did that so you WOULDNT have the context polluting your window and only have the intent"

- **Spawn with their words as the prompt, and nothing more.** No discovery first, no reading code, no findings, scope or plan of your own added. The spawned agent does its own discovery.
- **Pass the request as one literal argument** so the shell can't expand it: `pu spawn '<request>' --name <task> --base origin/master`. If the request contains a single quote, write it to a file in your scratchpad and use `pu spawn --file <path>`.

### 0.3. A worktree gets a working agent, never a blank terminal

> "why are there blank terminals in those worktrees with no working agents ... why didnt you just spawn agents"

- **A worktree exists because an agent was spawned to do a task in it.** Never `pu spawn --agent terminal`, or `pu spawn` with no prompt, to get an empty worktree to edit from elsewhere.
- **Each worktree belongs to the agent working in it.** Don't edit, build or commit in another agent's worktree. To give it more work, `pu send` to that agent.

### 0.4. Edited the main checkout by mistake?

Stop. Set every change aside, staged, unstaged and untracked: `git stash push -u -m "<unique-tag>"`, note its SHA from `git stash list --format='%H %gs'`, and check `git status` is clean. Then `pu spawn` an agent with the original task, telling it to start with `git stash apply <sha>` and to drop that stash entry once it has checked the changes arrived. Tell the person what happened.

## 1. TECH STACK & ARCHITECTURE

### 1.1. Core Technology Stack

- **Full-Stack**: Next.js 15 App Router + TypeScript + Tailwind + shadcn/ui
- **Database**: PostgreSQL + Drizzle ORM (local deployment via Docker)
- **AI**: Ollama (local models) + Vercel AI SDK + OpenRouter + Google AI SDK
- **Auth**: Passwordless — passkeys (WebAuthn) + magic links; opaque session tokens, SHA3-256 hashed at rest
- **File Storage**: Local filesystem with metadata in PostgreSQL
- **Real-time**: Socket.IO for live collaboration
- **Deployment**: Docker containers on Mac Studio (local deployment)

### 1.2. Monorepo Architecture

This project uses a bun workspace with the following structure:

- `apps/web`: The main Next.js 15 frontend and backend application
- `apps/realtime`: A dedicated Socket.IO service for real-time communication
- `apps/processor`: Express-based file/OCR processing pipeline
- `packages/db`: The centralized Drizzle ORM package containing database schema, migrations, and query logic
- `packages/lib`: Shared utilities, types, and functions used across the monorepo
- `types/`: Global TypeScript types
- `scripts/`: Helper scripts

**Database Schema**: Entry point at `packages/db/src/schema.ts`; migrations emit to `packages/db/drizzle/`.

### 1.3. Key Dependencies

**Frontend & UI:**
- Next.js 15.3.5 with App Router
- React ^19.0.0 + TypeScript ^5.8.3
- Tailwind CSS ^4 + shadcn/ui components
- TipTap rich text editor with markdown support
- Monaco Editor for code editing
- @dnd-kit for drag-and-drop functionality

**Backend & Database:**
- Drizzle ORM ^0.32.2 with PostgreSQL
- Passwordless auth: `@simplewebauthn/server` for passkeys, magic-link tokens, opaque session tokens (SHA3-256 hashed at rest)

**AI & Real-time:**
- Vercel AI SDK ^4.3.17
- Ollama AI provider ^1.2.0 for local models
- @ai-sdk/google ^1.2.22, @ai-sdk/anthropic ^1.2.12, @ai-sdk/openai ^1.3.23
- @openrouter/ai-sdk-provider 0.7.2 for cloud models
- Socket.IO ^4.7.5 for real-time collaboration

**State Management:**
- Zustand for client state
- SWR for server state and caching

## 2. NEXT.JS 15 ROUTE HANDLER REQUIREMENTS

### 2.1. Breaking Change: Dynamic Route params are Promises

**CRITICAL**: In Next.js 15, `params` in dynamic routes are Promise objects. You MUST await `context.params` before destructuring.

```typescript
// ✅ CORRECT Pattern
export async function GET(
  request: Request,
  context: { params: Promise<{ id: string }> }
) {
  const { id } = await context.params; // Must await params
  return Response.json({ id });
}

// ❌ INCORRECT Pattern
export async function GET(
  request: Request,
  { params }: { params: { id: string } } // WRONG: params is a Promise
) {
  // This will fail in Next.js 15
}
```

### 2.2. Request Handling Standards

- **Get Request Body**: `const body = await request.json();`
- **Get Search Params**: `const { searchParams } = new URL(request.url);`
- **Return JSON**: `return Response.json(data)` or `return NextResponse.json(data)`

## 3. DEVELOPMENT STANDARDS

### 3.1. Code Quality Principles

- **No `any` types** - Always use proper TypeScript types
- **Explicit over implicit** - Clear, self-documenting code
- **Right-first approach** - Build the ideal solution from the start
- **Consistent patterns** - Follow established conventions

### 3.2. Coding Style & Naming Conventions

- TypeScript strict mode; ESM modules
- **Filenames**: kebab-case (`image-processor.ts`), with exceptions:
  - React hooks: camelCase matching export (`useAuth.ts`)
  - Zustand stores: camelCase with `use` prefix (`useAuthStore.ts`)
  - React components: PascalCase (`UserProfile.tsx`)
- **Variables/functions**: camelCase
- **Constants**: UPPER_SNAKE_CASE
- **Types/enums**: PascalCase
- Format with Prettier; lint with Next/ESLint (`apps/web/eslint.config.mjs`)
- Keep diffs minimal and focused

### 3.3. Critical Patterns

**Message Content Structure:**
```typescript
// ✅ CORRECT - Always use message parts structure
const message = {
  parts: [
    { type: 'text', text: "Hello world" }
  ]
};
```

**Permission Logic:**
```typescript
// ✅ CORRECT - Use centralized permissions
import { getUserAccessLevel, canUserEditPage } from '@pagespace/lib/permissions/permissions';
const accessLevel = await getUserAccessLevel(userId, pageId);
```

**Database Access:**
```typescript
// ✅ CORRECT - Always use Drizzle subpath imports
import { db } from '@pagespace/db/db';
import { pages } from '@pagespace/db/schema/core';
const page = await db.select().from(pages);
```

## 4. BUILD, TEST, AND DEVELOPMENT COMMANDS

### 4.1. Development Commands

```bash
# Install dependencies
bun install

# Environment setup
cp .env.example .env
# Also: apps/web/.env.example → apps/web/.env if needed

# Database (local)
bun run dev:db              # Starts Postgres + runs migrations
docker compose up -d        # Alternative

# Develop all apps
bun run dev                  # Runs Turbo dev across packages

# Focus a single app
bun run --filter 'web' dev
bun run --filter 'realtime' dev
bun run --filter '@pagespace/processor' dev

# Build and quality checks
bun run build                # Build all apps
bun run typecheck            # TypeScript checks
bun run lint                 # ESLint
bun run --filter 'web' build # Build web app only
bun run --filter 'web' lint  # Lint web app only

# Database tasks
bun run db:generate          # Create migrations
bun run db:migrate           # Apply migrations
bun run --filter '@pagespace/db' db:studio  # Browse schema
```

### 4.2. Testing Guidelines

- No global test runner is enforced yet. When adding tests:
  - Prefer unit tests for `packages/lib`/`apps/processor` (`*.test.ts` next to source or in `__tests__/`)
  - Add a `test` script in the target package and run with `bun run --filter '<pkg>' test`
  - Use `bun run typecheck` and `bun run lint` as gates before PRs

## 5. PAGESPACE DOMAIN EXPERT AGENTS

PageSpace has 17 specialized domain expert agents with deep knowledge of specific subsystems.

### 5.1. Core Infrastructure (5 agents)

- **Authentication & Security Expert**: passkey/magic-link auth, opaque session tokens, CSRF protection, encryption, rate limiting, session management
- **Database & Schema Expert**: Drizzle ORM, PostgreSQL, migrations, schema design, query optimization
- **Permissions & Authorization Expert**: RBAC, drive membership, page permissions, access control logic
- **Real-time Collaboration Expert**: Socket.IO, live sync, conflict resolution, event broadcasting
- **Monitoring & Analytics Expert**: Logging, tracking, performance metrics, error handling, usage analytics

### 5.2. AI Intelligence (3 agents)

- **AI System Architect**: AI providers, message flow, streaming, model capabilities, provider factory
- **AI Tools Integration Expert**: Tool calling, PageSpace tools, batch operations, search tools
- **AI Agents Communication Expert**: Agent roles, agent-to-agent communication, custom agents

### 5.3. Content & Workspace (4 agents)

- **Pages & Content Expert**: Page types, content management, CRUD operations, tree structure
- **Drives & Workspace Expert**: Drive management, membership, invitations, workspace organization
- **File Processing Expert**: File uploads, processor service, image optimization, content-addressed storage
- **Search & Discovery Expert**: Regex search, glob patterns, multi-drive search, mention system

### 5.4. Frontend & UX (3 agents)

- **Frontend Architecture Expert**: Next.js 15, App Router, components, state management, Zustand, SWR
- **Editor System Expert**: Tiptap, Monaco, document state, auto-save, Prettier integration
- **Canvas Dashboard Expert**: Shadow DOM, custom HTML/CSS, navigation, security sanitization

### 5.5. API & Integration (2 agents)

- **API Routes Expert**: Next.js routes, async params, request handling, error responses, middleware
- **MCP Integration Expert**: MCP tokens, document operations, protocol integration, external tools

## 6. COMMON WORKFLOWS

### 6.1. Development Workflows

1. **Adding new API routes**: Follow Next.js 15 async params pattern (see Section 2.1)
2. **Database changes**: Update schema in `packages/db`, generate migrations with `bun run db:generate`
3. **New components**: Follow existing patterns in `components/` directory
4. **Permission changes**: Update centralized logic in `@pagespace/lib/permissions/permissions`

### 6.2. Commit & Pull Request Guidelines

- **Commits**: short, imperative subject (≤72 chars), optional scope like `[web]`, `[processor]`
- **PRs**: clear description, linked issues, screenshots for UI, note DB migrations and any `.env` or config changes. Include reproduction/verification steps.
- **Before opening**: run `bun run build`, `bun run typecheck`, and relevant `db:*` tasks
- **Documentation**: When changes land, update any user-visible notes. Changelog entries go in a new `changelog.d/<branch-name>.md` fragment, never directly in `CHANGELOG.md`'s `## [Unreleased]` (CI fails that; see `changelog.d/README.md`)

## 7. SECURITY & CONFIGURATION

- Never commit secrets. Base config in `.env.example`; runtime in `.env`
- Important vars: `DATABASE_URL`, encryption keys, `WEB_APP_URL`, `NEXT_PUBLIC_*`, service ports
- For self‑host, see `docker-compose.yml`

## 8. PLANNING & BOARD (PageSpace)

Epics are planned and tracked in the **PageSpace** drive (`lng6q95adrfndmdnnf9z8g6p`), under its `Dev` folder, with the `pagespace` CLI and the `/task` skill. Plans, Tasks and the channels below all live there. Never keep a plan or task list only in local files.

| What | Page / id |
|------|-----------|
| Tasks board (Epic → Phase → Leaf) | `Tasks` — `gi4tx38tm7uhbr7f5z4a3pfg` |
| Artifact conventions | `Library/Task artifacts and linking` — `g85ms8pvm60jyl1hgnbup1xs` |
| Universal prompts | `Library/Universal prompts` — Builder contract `dot7lei5durql366ies3ykio`, Reviewer contract `rdutrnh2chccjf08p9bpw9g2`, Orchestrator stage loop `lvxnv6ot26ostm4ypl8qjwv5` |
| Plans / Prompts / Reviews | `Plans` `mo8coxglrfwejcb3kejgq0u4` · `Prompts` `kqxmlcoxk05fq3tlb6ljb5e7` · `Reviews` `q9akt97auagozom4bstot28d` (one subfolder per epic) |
| Channels | Epic Updates `fo15daap3ns9hst5895qxv2a` · Incidents `oh8kvrr82mqjwtrvsxvjjdvd` |

- Leaf statuses: To Do (`pending`) → Ready → In Progress → In Review → Done (`completed`); Blocked at any point. Done is granted only from an independent review record.
- Task codes in use:
  - `IMG` (Imago epic — `Plan — Imago` `i8mztmt39q5urnaw7y7aket4`; leaf PRs target the integration branch `pu/imago`).
  - `IMX` (Imago everywhere — `Plan — Imago everywhere` `cxasnpkwwpkrjzwefdpk1ny6`, board `bu3pd6vgxs97f0tti5s4pc5k` on Tasks; one PR per phase against master; ADR 0013). Deliveries are posted on Epic Updates (`pagespace channels send fo15daap3ns9hst5895qxv2a "…"`).
- ADRs live in `docs/adr/` (next number = highest + 1).
