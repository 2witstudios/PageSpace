import { dirname, join } from "path";
import { fileURLToPath } from "url";
import { FlatCompat } from "@eslint/eslintrc";
import betterTailwind from "eslint-plugin-better-tailwindcss";
import { getDefaultSelectors } from "eslint-plugin-better-tailwindcss/defaults";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const compat = new FlatCompat({
  baseDirectory: __dirname,
});

// Matches `<anything>.query.<table>.findMany(...)` — not hard-coded to a `db` identifier, so it
// also catches the transaction/injected handles this codebase actually uses for the same
// Drizzle relational query API (e.g. `tx.query.pages.findMany`, `database.query.pages.findMany`).
// `ObjectExpression.arguments` uses esquery's field-name qualifier to anchor the object to the
// call's own `arguments` position (i.e. its options object), so `:has(ObjectExpression.arguments
// > Property[key.name='limit'])` only matches a `limit` that is a DIRECT key of that options
// object — a `limit` nested inside a `with: { children: { limit } }` relation, or anywhere else
// in the subtree, does not falsely satisfy the root query's own boundedness.
//
// Known limitation: this is a syntactic AST pattern, not a type-aware check, so it only
// catches the call written out as `<handle>.query.<table>.findMany(...)` at the call site.
// Aliasing the query object first (`const q = db.query.taskItems; q.findMany(...)`) evades
// it, the same way the original `db`-only selector missed `tx`/`database` until reviewed.
// If that pattern shows up in practice, the durable fix is a typed wrapper in packages/db
// that makes `limit` a required parameter — immune to call-shape variation entirely — not
// another AST special case here.
const unboundedFindManyRule = {
  selector:
    "CallExpression[callee.property.name='findMany'][callee.object.object.property.name='query']:not(:has(ObjectExpression.arguments > Property[key.name='limit']))",
  message:
    "<handle>.query.<table>.findMany(...) needs a `limit` as a direct key of its options object — unbounded findMany() OOM-crashed prod on 2026-07-18. Add `limit: <n>`, or use findFirst() if you only need one row.",
};

// Package barrels: every import names its leaf, so a bundle never drags in the rest.
const barrelImports = [
  {
    name: "@pagespace/db",
    message:
      "Use subpath imports: @pagespace/db/db, @pagespace/db/operators, or @pagespace/db/schema/<name>",
  },
  {
    name: "@pagespace/lib",
    message:
      "Use a specific subpath import e.g. @pagespace/lib/auth/session-service",
  },
  {
    name: "@pagespace/lib/audit",
    message:
      "Use the specific leaf subpath (e.g. @pagespace/lib/audit/audit-log, not @pagespace/lib/audit)",
  },
  {
    name: "@pagespace/lib/auth",
    message:
      "Use the specific leaf subpath (e.g. @pagespace/lib/auth/session-service, not @pagespace/lib/auth)",
  },
  {
    name: "@pagespace/lib/content",
    message:
      "Use the specific leaf subpath (e.g. @pagespace/lib/content/tree-utils, not @pagespace/lib/content)",
  },
  {
    name: "@pagespace/lib/encryption",
    message:
      "Use the specific leaf subpath: @pagespace/lib/encryption/encryption-utils",
  },
  {
    name: "@pagespace/lib/integrations",
    message:
      "Use the specific leaf subpath (e.g. @pagespace/lib/integrations/types, not @pagespace/lib/integrations)",
  },
  {
    name: "@pagespace/lib/integrations/providers",
    message:
      "Use @pagespace/lib/integrations/providers/builtin-providers",
  },
  {
    name: "@pagespace/lib/logging",
    message:
      "Use the specific leaf subpath (e.g. @pagespace/lib/logging/logger-config, not @pagespace/lib/logging)",
  },
  {
    name: "@pagespace/lib/monitoring",
    message:
      "Use the specific leaf subpath (e.g. @pagespace/lib/monitoring/activity-tracker, not @pagespace/lib/monitoring)",
  },
  {
    name: "@pagespace/lib/notifications",
    message:
      "Use the specific leaf subpath (e.g. @pagespace/lib/notifications/notifications, not @pagespace/lib/notifications)",
  },
  {
    name: "@pagespace/lib/permissions",
    message:
      "Use the specific leaf subpath (e.g. @pagespace/lib/permissions/permissions, not @pagespace/lib/permissions)",
  },
  {
    name: "@pagespace/lib/repositories",
    message:
      "Use the specific leaf subpath (e.g. @pagespace/lib/repositories/page-repository, not @pagespace/lib/repositories)",
  },
  {
    name: "@pagespace/lib/security",
    message:
      "Use the specific leaf subpath (e.g. @pagespace/lib/security/url-validator, not @pagespace/lib/security)",
  },
  {
    name: "@pagespace/lib/sheets",
    message:
      "Use the specific leaf subpath (e.g. @pagespace/lib/sheets/sheet, not @pagespace/lib/sheets)",
  },
  {
    name: "@pagespace/lib/utils",
    message:
      "Use the specific leaf subpath (e.g. @pagespace/lib/utils/enums, not @pagespace/lib/utils)",
  },
  {
    name: "@pagespace/lib/validators",
    message:
      "Use the specific leaf subpath (e.g. @pagespace/lib/validators/id-validators, not @pagespace/lib/validators)",
  },
];

// Imago's code: its screens, and everything under them. Parentheses are extglob syntax to
// minimatch, hence the escapes.
const IMAGO_FOLDERS = ["src/imago", "src/app/\\(imago\\)"];
const imagoFiles = (...globs) =>
  IMAGO_FOLDERS.flatMap((folder) => globs.map((glob) => `${folder}/${glob}`));

// The folders that hold the features Imago shares with the signed-out pages (and with the server, for lib and services).
const SHARED_FOLDERS = "src/{components,contexts,hooks,lib,services,stores,test,types}";

// The token lock's source of truth: better-tailwindcss resolves classes against Imago's own
// stylesheet, so a default-theme class (one classic may use) is unknown here.
const imagoStylesheet = join(__dirname, "src/app/(imago)/globals.css");

const eslintConfig = [
  ...compat.extends("next/core-web-vitals", "next/typescript"),
  {
    rules: {
      "@typescript-eslint/no-unused-vars": [
        "error",
        {
          argsIgnorePattern: "^_",
          varsIgnorePattern: "^_",
        },
      ],
      "no-restricted-imports": [
        "error",
        {
          paths: barrelImports,
        },
      ],
    },
  },
  {
    // Unbounded <handle>.query.<table>.findMany() calls: production Postgres OOM-crashed on
    // 2026-07-18 because a task-list route called findMany() with no `limit`, on a table
    // that grows without bound. This flags any NEW findMany() call whose options object
    // (or lack of one) has no direct `limit` key. findFirst() is exempt — it's inherently
    // single-row. Pre-existing violations are suppressed with a per-call-site
    // `eslint-disable-next-line`, NOT a file- or severity-level override — so a new unbounded
    // findMany added anywhere, including in an already-flagged file, still errors.
    rules: {
      "no-restricted-syntax": ["error", unboundedFindManyRule],
    },
  },
  {
    // AI stream surfaces: a stale closure here is not a re-render bug, it is a RUNAWAY AGENT.
    //
    // Streams are server-owned and deliberately survive a client disconnect, so the only thing
    // that stops a generation is an explicit abort naming it correctly. Every stale value in
    // these files — a captured conversationId, a captured messageId, a captured isStreaming —
    // means Stop names the wrong stream (or nothing), the fetch is cancelled, the button flips
    // back to Send, and the server keeps generating, keeps running write tools, and KEEPS
    // BILLING while the user believes it stopped. That has now happened repeatedly.
    //
    // `react-hooks/exhaustive-deps` catches exactly this, and it was already enabled — as a
    // WARNING, via next/core-web-vitals. `bun run lint` exits 0 on warnings, so CI reported
    // "14/14 successful" while the rule was pointing straight at a missing dep in handleStop.
    // The signal existed and was wired to nothing.
    //
    // Scoped to the files that own stream identity, and verified to be at ZERO violations and
    // ZERO suppressions when added — so this costs nothing today and fails CI on the next one.
    // If it fires, do not silence it: a dep you are tempted to omit here is a stop button you
    // are about to break.
    files: [
      "src/hooks/useChannelStreamSocket.ts",
      "src/hooks/useAgentChannelMultiplayer.ts",
      "src/hooks/useAppStateRecovery.ts",
      "src/contexts/GlobalChatContext.tsx",
      "src/components/agents/chat/useAgentSessionChat.ts",
      "src/components/agents/chat/useAssistantSessionChat.ts",
      "src/lib/ai/shared/hooks/useChatSession.ts",
      "src/hooks/useStopStream.ts",
    ],
    rules: {
      "react-hooks/exhaustive-deps": "error",
    },
  },
  {
    // Functional-core purity boundary: src/lib/workflows/core/ holds the pure
    // decision logic for workflow steps (arg templating, step planning,
    // validation, budget selection). Purity is a hard contract, not a
    // convention — these modules take everything they need (schema maps,
    // payloads, timestamps) as arguments and perform no I/O, so their tests
    // need no mocks and their behavior is fully specified by inputs. Runtime
    // imports of the db, services, AI tool modules, or Node builtins would
    // silently break that contract; `import type` is fine (erased at compile
    // time). Sibling core modules and zod are the only runtime dependencies.
    files: ["src/lib/workflows/core/**/*.ts"],
    rules: {
      "no-restricted-imports": "off",
      "@typescript-eslint/no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              group: ["@pagespace/db", "@pagespace/db/*"],
              allowTypeImports: true,
              message:
                "Pure core: no database access. Take data as function arguments; the shell (workflow-executor.ts, API routes) owns I/O.",
            },
            {
              group: ["@pagespace/lib", "@pagespace/lib/*"],
              allowTypeImports: true,
              message:
                "Pure core: @pagespace/lib leaves may perform I/O (db, logger, env). Inject what you need as arguments.",
            },
            {
              group: ["ai", "next", "next/*"],
              allowTypeImports: true,
              message: "Pure core: no AI SDK or framework dependencies.",
            },
            {
              group: ["node:*"],
              allowTypeImports: true,
              message:
                "Pure core: no Node builtins (fs, http, crypto). Randomness/time/IDs are injected by the shell.",
            },
            {
              group: ["../*"],
              allowTypeImports: true,
              message:
                "Pure core: runtime imports may only come from sibling core modules (./x) or zod. Anything outside core/ is shell territory — inject it as an argument.",
            },
            {
              // The `@/*` workspace alias resolves anywhere under apps/web/src
              // — API routes, the tool registry, the executor itself — all of
              // which do real I/O. The bare `../*` ban above only stops
              // relative parent-traversal; without this, `@/lib/workflows/
              // workflow-executor` (db, generateText, fetch) or any other
              // absolute-aliased shell module imports into core/ completely
              // silently, no matter how deep or unrelated to workflows it is.
              group: ["@/*"],
              allowTypeImports: true,
              message:
                "Pure core: the @/ alias reaches shell code anywhere in apps/web/src. Runtime imports may only come from sibling core modules (./x) or zod — inject anything else as an argument.",
            },
          ],
        },
      ],
      "no-restricted-globals": [
        "error",
        {
          name: "fetch",
          message: "Pure core: no network I/O. The shell owns all fetches.",
        },
        {
          name: "process",
          message:
            "Pure core: no environment access. Pass configuration in as arguments.",
        },
      ],
      "no-restricted-properties": [
        "error",
        {
          object: "Date",
          property: "now",
          message:
            "Pure core: no ambient clock. Take the timestamp as an argument.",
        },
        {
          object: "Math",
          property: "random",
          message:
            "Pure core: no ambient randomness. Take random values/IDs as arguments.",
        },
      ],
    },
  },
  {
    // Core tests live beside the modules they specify and may use anything
    // (test harness, fixtures, node builtins) — the purity contract applies
    // to the modules under test, not the tests.
    files: ["src/lib/workflows/core/**/*.test.ts"],
    rules: {
      "@typescript-eslint/no-restricted-imports": "off",
      "no-restricted-globals": "off",
      "no-restricted-properties": "off",
    },
  },
  // Imago (ADR 0013): its own folders, and the shared ones its features live in.
  {
    files: [...imagoFiles("**/*.{ts,tsx}"), `${SHARED_FOLDERS}/**/*.{ts,tsx}`],
    ignores: [
      // The wrappers themselves, and the one redirect that leaves Imago (to sign-in).
      "src/imago/routing/**",
      "src/imago/lib/auth/get-viewer.ts",
      // Used by the signed-out pages, whose addresses are not Imago's.
      "src/components/DeepLinkHandler.tsx",
      "src/components/account/AccountDeletedView.tsx",
      "src/components/agent-auth/AgentAuthLink.tsx",
      "src/components/auth/MagicLinkRedeem.tsx",
      "src/components/orgs/OrgInviteCard.tsx",
      "src/hooks/useOAuthSignIn.ts",
      // Has its own, stricter import rule above.
      "src/lib/workflows/core/**",
    ],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          paths: [
            ...barrelImports,
            {
              name: "lucide-react",
              importNames: ["Sparkles", "Sparkle", "SparklesIcon", "WandSparkles"],
              message:
                "No sparkles in Imago: Imago itself is ImagoOrb (ui/metal/imago-orb), any other agent or AI thing is Bot, and anything else uses its own page-type icon.",
            },
            {
              name: "next/link",
              message:
                "Imago's hrefs are its own paths (/<drive>/files): use @/imago/routing/link, which writes the browser address (/d/<drive>/files).",
            },
            {
              name: "next/navigation",
              importNames: ["useRouter", "usePathname", "redirect", "permanentRedirect"],
              message:
                "Imago's paths are its own (/<drive>/files, not /d/<drive>/files): use @/imago/routing/navigation (hooks) or @/imago/routing/redirect.",
            },
          ],
        },
      ],
    },
  },
  // Token-locked Tailwind (ADR 0007, from myimago's ADR 0028): classes must
  // come from the imago theme in globals.css. Arbitrary values and
  // properties, per-element dark/color-scheme variants, unknown, conflicting
  // and duplicate classes fail here.
  {
    files: imagoFiles("**/*.tsx", "**/*-class.ts"),
    // Retained feature JSX is checked against its separately scoped classic
    // stylesheet. The Imago shell keeps the original strict token lock.
    ignores: ["src/imago/retained-adapters/**"],
    plugins: { "better-tailwindcss": betterTailwind },
    settings: { "better-tailwindcss": { entryPoint: imagoStylesheet } },
    rules: {
      "better-tailwindcss/no-unknown-classes": "error",
      "better-tailwindcss/no-conflicting-classes": "error",
      "better-tailwindcss/no-duplicate-classes": "error",
      "better-tailwindcss/no-restricted-classes": [
        "error",
        {
          restrict: [
            {
              pattern: "\\[",
              message:
                "Arbitrary values and properties bypass the design tokens; add a token to the theme instead.",
            },
            {
              // Any variant ending in dark (dark:, not-dark:, group-dark:)
              // or naming a color scheme.
              pattern: "(^|[:-])(dark|scheme-[a-z-]+):",
              message:
                "Theme colors come from light-dark() tokens; do not add per-element color-scheme variants.",
            },
            {
              // An iPad in desktop-class mode (the iOS app, Safari's desktop request) reports a
              // fine pointer, so these miss the one tablet that most needs them.
              pattern: "(^|:)pointer-(coarse|fine):",
              message:
                "pointer-coarse:/pointer-fine: miss a desktop-class iPad; use touch: or mouse: (globals.css).",
            },
            {
              pattern: "^scheme-",
              message: "color-scheme is owned by <html data-theme> in globals.css.",
            },
          ],
        },
      ],
    },
  },
  {
    files: [`${SHARED_FOLDERS}/**/*.tsx`, "src/imago/retained-adapters/**/*.tsx"],
    // Its class names are made up.
    ignores: ["src/components/ui/__tests__/alert.test.tsx"],
    plugins: { "better-tailwindcss": betterTailwind },
    settings: { "better-tailwindcss": { entryPoint: join(__dirname, "src/imago/retained-adapters/retained.source.css") } },
    rules: {
      // Literal custom CSS selectors / semantic markers in the retained styles,
      // plus a type-index string the analyzer sees inside a cn() expression.
      "better-tailwindcss/no-unknown-classes": ["error", { ignore: ["^(dark|prose-xs|prose-chat|prose-red|find-highlight|find-highlight-current|not-prose|print-page-number|breadcrumb|editor-readonly|middle-section-scroll|holographic-card|liquid-glass-thin|toaster|status)$"] }],
      "better-tailwindcss/no-duplicate-classes": "error",
    },
  },
  // Variant class modules hold nothing but class strings, under whatever
  // variable names read best (`base`, `tones`, `sizes`), so every string and
  // object value in them is checked, not only the default `className` names.
  {
    files: imagoFiles("**/*-class.ts"),
    settings: {
      "better-tailwindcss": {
        entryPoint: imagoStylesheet,
        selectors: [
          ...getDefaultSelectors(),
          {
            kind: "variable",
            name: ".*",
            match: [{ type: "strings" }, { type: "objectValues" }],
          },
        ],
      },
    },
  },
  {
    // Edge-runtime import graph: middleware.ts and every module it
    // (transitively) imports compiles for the Edge runtime, where db access
    // and @pagespace/lib's Node-only logger crash at request time — the
    // 2026-07-07 prod outage. The next.config.ts edge build guard is the
    // backstop; this rule surfaces the mistake in the editor/lint instead of
    // at build. Keep this file list in sync with middleware.ts's imports.
    // Must stay after the Imago blocks: they set the same rule for src/imago,
    // and in flat config the last match replaces the earlier one.
    files: [
      "src/middleware.ts",
      "src/middleware/monitoring.ts",
      "src/middleware/security-headers.ts",
      "src/lib/auth/origin-validation.ts",
      "src/lib/auth/cookie-config.ts",
      "src/lib/auth/token-prefixes.ts",
      "src/lib/logging/edge-logger.ts",
      "src/lib/request-id/request-id.ts",
      "src/lib/monitoring/ingest-sanitizer.ts",
      "src/lib/well-known/rewrites.ts",
      "src/lib/security/edge-client-ip.ts",
      "src/lib/auth/native-shell.ts",
      "src/lib/imago/page-redirect.ts",
      "src/imago/lib/auth/sign-in-url.ts",
    ],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          // `paths` entries match the exact specifier only — required for the
          // @/lib/auth barrel ban, since a gitignore-style `group` pattern
          // would also match the allowed leaf modules under @/lib/auth/*.
          paths: [
            {
              name: "@/lib/auth",
              message:
                "Edge-runtime middleware graph: the @/lib/auth barrel drags in db + sessions + permissions. Import the specific leaf (e.g. @/lib/auth/token-prefixes, @/lib/auth/origin-validation).",
            },
            {
              name: "@/lib/auth/index",
              message:
                "Edge-runtime middleware graph: the @/lib/auth barrel drags in db + sessions + permissions. Import the specific leaf (e.g. @/lib/auth/token-prefixes, @/lib/auth/origin-validation).",
            },
          ],
          patterns: [
            {
              group: ["@pagespace/db", "@pagespace/db/*"],
              message:
                "Edge-runtime middleware graph: no database access. Persist via the /api/internal/monitoring/ingest route (Node runtime) instead.",
            },
            {
              // Everything under @pagespace/lib except the pure leaves the
              // edge build legitimately bundles: api-contract-version (a
              // constant, security-headers.ts) and the two dev-preview leaves
              // middleware.ts / security-headers.ts read to recognise a
              // preview host — preview-host (string functions only) and
              // dev-preview-env (process.env reads only; no logger, no db) —
              // and imago/imago-routes (Imago's addresses and where the
              // old ones moved; no imports at all),
              // and security/storage-csp-sources and observability/trim-addresses
              // (string functions only, no imports).
              // Anything new added here must stay import-free of Node APIs;
              // next.config.ts's edgeNodeOnlyGuard is the build-time backstop.
              regex: "^@pagespace/lib(?!/api-contract-version$)(?!/services/sandbox/preview/preview-host$)(?!/services/sandbox/preview/dev-preview-env$)(?!/imago/imago-routes$)(?!/security/storage-csp-sources$)(?!/observability/trim-addresses$)(/.*)?$",
              message:
                "Edge-runtime middleware graph: @pagespace/lib is Node-only (logger uses os/process.on; many leaves import the db). Use edge-safe leaf modules under apps/web/src, e.g. @/lib/logging/edge-logger.",
            },
          ],
        },
      ],
    },
  },
];

export default eslintConfig;
