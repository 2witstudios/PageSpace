import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

import { renderToolContent, toolRenderers, SPECIAL_HANDLED_TOOLS, CLI_TOOL_NAMES } from '../registry';
import { DIFF_TOOL_NAMES } from '../tool-significance';

/**
 * Coverage guard: every AI tool must have a rich renderer.
 *
 * We derive the authoritative tool list straight from the tool definition files
 * in `apps/web/src/lib/ai/tools/*-tools.ts` (the same modules assembled into
 * `pageSpaceTools`) by scanning for `<name>: tool({` declarations — in a plain
 * exported object literal or nested in a DI factory, both of which reach
 * `pageSpaceTools` via their `*-tools-runtime.ts` wrapper. This avoids
 * importing the server tool graph (db pool, dns, etc.) into a unit test while
 * still failing the moment a tool is added without a renderer.
 *
 * A tool is "covered" if it is registered in `toolRenderers` or listed in
 * `SPECIAL_HANDLED_TOOLS` (tools rendered as full-width cards outside the
 * registry, e.g. the task tools and ask_agent).
 */

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const TOOLS_DIR = path.resolve(process.cwd(), 'src/lib/ai/tools');

/**
 * Matches a tool declaration key: `<name>: tool(`, at any indent.
 *
 * Tools are declared in two shapes, both of which end up in `pageSpaceTools`:
 * directly inside an exported object literal (two-space indent), or inside a
 * dependency-injection factory — `createSessionTools`, `createSandboxTools`,
 * whose `*-tools-runtime.ts` wrapper binds the deps and
 * folds the result into `pageSpaceTools` all the same. Pinning the scan to a
 * two-space indent made a formatting detail decide which tools exist, which
 * silently hid every factory-declared tool from the assertions below.
 */
const TOOL_KEY_RE = /^ {2,}([a-zA-Z_][a-zA-Z0-9_]*): tool\(/gm;

function collectToolNames(): string[] {
  const files = readdirSync(TOOLS_DIR).filter((f) => f.endsWith('-tools.ts'));
  const names = new Set<string>();
  for (const file of files) {
    const source = readFileSync(path.join(TOOLS_DIR, file), 'utf8');
    for (const match of source.matchAll(TOOL_KEY_RE)) {
      names.add(match[1]);
    }
  }
  return [...names].sort();
}

/**
 * Tools that ride `pageSpaceTools` today with no rich renderer yet.
 *
 * These are NOT an excuse list: they are the pre-existing gap the old
 * two-space-indent scan hid. Every entry here is declared inside a DI factory
 * (`createSessionTools` / `createSandboxTools`), so the scan never saw them and
 * the coverage assertion below passed vacuously for the whole session + shell
 * surface. Widening the scan makes them visible; recording them here keeps the
 * assertion enforcing on everything else while the renderers are designed.
 *
 * The two guards below keep the ledger honest in both directions: it cannot
 * grow SILENTLY — a new uncovered tool fails the coverage assertion until
 * someone adds it here deliberately, in a reviewable diff, with a reason — and
 * an entry that gains a renderer (or stops existing) must be deleted from here
 * or the test fails. Adding a line is a decision to defer a renderer, never a
 * way to make an unexpected failure go away.
 *
 * WHAT THIS LEDGER DOES NOT DO is give the gap an owner (review finding). It
 * stops CI forgetting; it cannot stop an EPIC forgetting, because nobody plans
 * work by reading a `Set` in a unit test. The five pane-grid verbs below —
 * `list_panes`, `resize_pane`, `move_pane`, `close_pane`, `arrange_panes` — are the headline
 * capability of the agent-session epic's Phase 3 and every one of them renders
 * as a raw payload, so they are carried on that epic's open-task list too:
 * `docs/2.0-architecture/agent-sessions.md` §4, item 8. Anything added here
 * that belongs to a live epic wants the same treatment.
 */
const PENDING_RICH_RENDERERS = new Set<string>([
  // session family (createSessionTools)
  'list_sessions',
  'spawn_session',
  'send_session',
  'read_session',
  'kill_session',
  'spawn_shell',
  'send_shell',
  'read_shell',
  'kill_shell',
  // pane-grid family (createSessionTools) — same surface, same gap: their
  // results are a grid geometry, and a rich card for one is a layout-diagram
  // design task rather than a payload reshuffle. Deferred with the rest of the
  // family so all of it lands as one coherent renderer set.
  'list_panes',
  'resize_pane',
  'move_pane',
  // `close_pane` is not a NEW gap: it replaces the capability
  // `move_pane(toParentId: null)` carried, which had no rich renderer either.
  'close_pane',
  'arrange_panes',
  // sandbox file family (createSandboxTools); its `bash` shares the CLI renderer
  'writeFile',
  'readFile',
  'editFile',
  // browser family (createBrowserTools, G6a). Their live view is the browser
  // pane the human-control work (G6b) builds; a per-call card before that pane
  // exists would be a second, weaker view of the same page. Screenshots reach
  // the model as image parts, not as a payload to render.
  'browser_navigate',
  'browser_click',
  'browser_type',
  'browser_read',
  'browser_screenshot',
  'browser_tabs',
]);

describe('tool renderer coverage', () => {
  const toolNames = collectToolNames();
  const covered = new Set<string>([...Object.keys(toolRenderers), ...SPECIAL_HANDLED_TOOLS]);

  it('scans the canonical tool definitions', () => {
    // Sanity: the scan found a realistic number of tools, so a path/regex
    // regression doesn't silently pass the coverage assertion below.
    expect(toolNames.length).toBeGreaterThan(80);
    expect(toolNames).toContain('create_page');
    expect(toolNames).toContain('list_calendar_events');
    // Shape pins: one tool from each declaration shape, so narrowing the regex
    // back to a single indent (and re-hiding the factory families) fails here
    // instead of silently shrinking the tool universe.
    expect(toolNames).toContain('spawn_session'); // createSessionTools factory
    expect(toolNames).toContain('open_page_pane');
    expect(toolNames).toContain('writeFile'); // createSandboxTools factory (camelCase key)
  });

  it('has a rich renderer for every AI tool', () => {
    const missing = toolNames.filter((name) => !covered.has(name) && !PENDING_RICH_RENDERERS.has(name));
    expect(
      missing,
      `Tools without a rich renderer: ${missing.join(', ')}.\n` +
        'Add an entry to toolRenderers in registry.tsx (or SPECIAL_HANDLED_TOOLS for full-card renderers).'
    ).toEqual([]);
  });

  it('keeps the pending-renderer ledger honest', () => {
    // An entry that gained a renderer, or that no longer names a real tool, is
    // stale: it must be deleted, so the ledger can never outlive the gap it
    // records.
    const known = new Set(toolNames);
    const stale = [...PENDING_RICH_RENDERERS].filter((name) => covered.has(name) || !known.has(name)).sort();
    expect(
      stale,
      `PENDING_RICH_RENDERERS is stale for: ${stale.join(', ')}.\n` +
        'These tools now have a renderer (or no longer exist) — remove them from the ledger.'
    ).toEqual([]);
  });

  it('does not register renderers for unknown tools', () => {
    // Guards against typos / stale entries drifting from the real tool set.
    // CLI_TOOL_NAMES entries are intentional client-side renderers (pi / pagespace-cli)
    // and are not in the PageSpace server tool set.
    const known = new Set(toolNames);
    const cliToolSet = new Set<string>(CLI_TOOL_NAMES);
    const orphanRegistry = Object.keys(toolRenderers).filter((name) => !known.has(name) && !cliToolSet.has(name));
    expect(orphanRegistry, `Registry entries for non-existent tools: ${orphanRegistry.join(', ')}`).toEqual([]);
  });
});

/**
 * Cross-check: tool-significance.ts's DIFF_TOOL_NAMES documents itself as the
 * "single source of truth" for which tools always render a diff (and are
 * therefore never folded into a ToolRunGroup) — but nothing imports it into
 * registry.tsx, so the claim was previously unenforced. This scans
 * registry.tsx's own source so the two can't silently drift apart: adding a
 * tool to DIFF_TOOL_NAMES without wiring RichDiffRenderer (or vice versa)
 * fails this test.
 */
describe('DIFF_TOOL_NAMES <-> RichDiffRenderer cross-check', () => {
  const registrySourcePath = path.resolve(__dirname, '../registry.tsx');
  const registrySource = readFileSync(registrySourcePath, 'utf8');

  function extractRendererBody(toolName: string): string | null {
    const lines = registrySource.split('\n');
    const keyLineRe = new RegExp(`^ {2}${toolName}: `);
    const startIdx = lines.findIndex((line) => keyLineRe.test(line));
    if (startIdx === -1) return null;

    const nextKeyOrEndRe = /^ {2}[a-zA-Z_]+: |^\};/;
    let endIdx = lines.length;
    for (let i = startIdx + 1; i < lines.length; i++) {
      if (nextKeyOrEndRe.test(lines[i])) {
        endIdx = i;
        break;
      }
    }
    return lines.slice(startIdx, endIdx).join('\n');
  }

  // The page-edit cards (replace_lines, insert_content, copy_content) draw
  // their diff through one shared helper, which picks the compact `diff` or
  // the legacy oldContent/newContent pair (CHAT-5).
  const DIFF_HELPER = 'renderPageEditDiff';

  it('the shared page-edit diff helper renders RichDiffRenderer', () => {
    const start = registrySource.indexOf(`function ${DIFF_HELPER}(`);
    expect(start, `${DIFF_HELPER} must be defined in registry.tsx`).toBeGreaterThan(-1);
    const body = registrySource.slice(start, registrySource.indexOf('\n}\n', start));
    expect(body).toContain('<RichDiffRenderer');
  });

  it('every DIFF_TOOL_NAMES entry has a registry.tsx renderer that uses RichDiffRenderer', () => {
    const missing = [...DIFF_TOOL_NAMES].filter((name) => {
      const body = extractRendererBody(name);
      return !body || !(body.includes('RichDiffRenderer') || body.includes(`${DIFF_HELPER}(`));
    });
    expect(
      missing,
      `DIFF_TOOL_NAMES (tool-significance.ts) claims these tools always render a diff, ` +
        `but their registry.tsx renderer doesn't reference RichDiffRenderer: ${missing.join(', ')}.\n` +
        'Either wire up RichDiffRenderer for them in registry.tsx, or remove them from DIFF_TOOL_NAMES.'
    ).toEqual([]);
  });
});

describe('list_environments renderer — user language, never the code token', () => {
  it('renders a cloud env as "cloud" and a machine as "your computer" — never the substrate value', () => {
    const content = renderToolContent({
      toolName: 'list_environments',
      parsedInput: null,
      parsedOutput: {
        environments: [
          { id: 'a78aoz3je2ycbofz79zgez9q', label: "This conversation's own sandbox", substrate: 'sprite', kind: 'conversation' },
          { id: 'j945few5ssv75k5ad0bowbb4', label: 'staging', substrate: 'sprite', kind: 'environment' },
          { id: 'dw9jthqyaza6ga3b6m5nmpqw', label: 'my-laptop', substrate: 'local', kind: 'environment' },
        ],
        notice: 'copy an id',
      },
      output: null,
    });
    const text = JSON.stringify(content);
    expect(text).toContain('staging');
    expect(text).toContain('cloud');
    expect(text).toContain('your computer');
    expect(text).toContain('this conversation');
    // The epic's naming rule: `sprite` is a code token and must never surface.
    expect(text).not.toContain('sprite');
  });
});

describe('create_environment renderer', () => {
  const render = (parsedOutput: Record<string, unknown>) =>
    renderToolContent({ toolName: 'create_environment', parsedInput: { name: 'staging' }, parsedOutput, output: null });

  it('names the new environment in user language, with the id the next call uses', () => {
    const text = JSON.stringify(render({ success: true, environment: { id: 'e1', label: 'staging', substrate: 'sprite', driveId: 'd1' } }));
    expect(text).toContain('staging (cloud)');
    expect(text).toContain('e1');
    expect(text).not.toContain('sprite');
  });

  it('never says an environment was created when the call was refused', () => {
    expect(JSON.stringify(render({ success: false, error: 'An environment with this name already exists' })) ?? '').not.toContain('Environment created');
  });
});
