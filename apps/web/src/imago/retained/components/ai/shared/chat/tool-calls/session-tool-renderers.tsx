import React from 'react';
import { maskSecretsInText } from '@/lib/ai/tools/mask-secrets';
import type { ToolRenderer } from './registry';
import { ActionResultRenderer } from './ActionResultRenderer';
import { RichContentRenderer } from './RichContentRenderer';

type Fields = Record<string, unknown>;

/** A text to show, with the secrets chat recognises hidden. */
const text = (value: unknown): string | undefined => (typeof value === 'string' && value !== '' ? maskSecretsInText(value) : undefined);
const list = (value: unknown): Fields[] => (Array.isArray(value) ? value.filter((item): item is Fields => typeof item === 'object' && item !== null) : []);
const lines = (...parts: (string | null | undefined | false)[]): string => parts.filter(Boolean).join('\n');

const environmentOf = (row: Fields): string | undefined => text((row.environment as Fields | undefined)?.label);

/** A titled block of text, or nothing when there is no text. */
const block = (title: string, content: string | undefined) =>
  content === undefined ? null : <RichContentRenderer title={title} content={content} plainText />;

// === Workers ===

const describeWorker = (worker: Fields): string => {
  const agent = text((worker.agent as Fields | null)?.title);
  return `  • ${text(worker.name) ?? 'Untitled'}${agent ? ` — ${agent}` : ''}${worker.isCaller === true ? ' (this conversation)' : ''}`;
};

const describeWorkspace = (workspace: Fields): string =>
  lines(text(workspace.name) ?? 'Untitled session', ...list(workspace.workers).map(describeWorker));

const describeShell = (shell: Fields): string => {
  const where = environmentOf(shell);
  return `  • ${text(shell.name) ?? 'Shell'}${where ? ` — ${where}` : ''}${text(shell.unavailable) ? ' (unavailable)' : ''}`;
};

const ROLES: Record<string, string> = { user: 'User', assistant: 'Agent' };

// === Panes ===

const PANE_KINDS: Record<string, string> = { chat: 'Conversation', terminal: 'Terminal', page: 'Page', ports: 'Dev server' };

const percent = (value: unknown): string | null => (typeof value === 'number' ? `${Math.round(value * 100)}%` : null);

/** The layout as an indented outline: what is beside what, and what each pane shows. */
function describePanes(nodes: Fields[]): string {
  const describe = (node: Fields): string => {
    const size = percent(node.fraction);
    const suffix = size ? ` (${size})` : '';
    if (node.nodeType !== 'pane') return `${node.axis === 'column' ? 'Stacked' : 'Side by side'}${suffix}`;
    const kind = PANE_KINDS[String(node.kind)] ?? 'Empty pane';
    return `${kind}${text(node.name) ? `: ${text(node.name)}` : ''}${suffix}`;
  };
  const seen = new Set<unknown>();
  const under = (parentId: unknown, depth: number): string[] =>
    nodes
      .filter((node) => (node.parentId ?? null) === parentId && !seen.has(node.nodeId))
      .sort((a, b) => Number(a.position) - Number(b.position))
      .flatMap((node) => {
        seen.add(node.nodeId);
        return [`${'  '.repeat(depth)}${describe(node)}`, ...under(node.nodeId, depth + 1)];
      });
  const ids = new Set(nodes.map((node) => node.nodeId));
  const roots = new Set(nodes.map((node) => node.parentId ?? null).filter((id) => id === null || !ids.has(id)));
  return [...roots].flatMap((id) => under(id, 0)).join('\n');
}

/** A layout change. Its result says only whether anything moved, so the card says what was asked. */
const layoutChange = (actionType: 'update' | 'move' | 'remove', describe: (input: Fields) => string): ToolRenderer =>
  function LayoutChange({ parsedInput, parsedOutput }) {
    if (parsedOutput.success !== true) return null;
    return (
      <ActionResultRenderer
        actionType={actionType}
        success
        title="Pane layout"
        message={parsedOutput.changed === false ? 'Nothing changed.' : describe(parsedInput ?? {})}
      />
    );
  };

/**
 * Keys that hold no text, named: Enter, Ctrl-C. Anything else answers undefined,
 * because it may be a password and nothing says whether the shell asked for one.
 */
const controlKeys = (keys: string): string | undefined =>
  /^[\x00-\x1f\x7f]+$/.test(keys)
    ? [...keys.replace(/\r\n/g, '\n')].map((char) =>
        char === '\x1b' ? 'Esc' : char === '\x7f' ? 'Backspace' : char === '\t' ? 'Tab' : char === '\r' || char === '\n' ? 'Enter' : `Ctrl-${String.fromCharCode(char.charCodeAt(0) + 64)}`).join(', ')
    : undefined;

/** Colour and cursor codes, which a terminal obeys and a card would print. */
const TERMINAL_CODES = /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[()*+\-./#%][A-Za-z0-9]|[@-Z\\^_=>])/g;

/**
 * Where a shell wrapped a long command at its last column: it prints a space and
 * goes back to the start of the line, which reaches this card as a line break.
 */
const WRAPPED_RE = /^([^\n]{20,}\S) \n(?=\S)/gm;
/** Joined until nothing changes, because a very long command wraps again and again. */
const joinWrapped = (output: string): string => {
  let joined = output;
  for (let i = 0; i < 100; i++) {
    const next = joined.replace(WRAPPED_RE, '$1');
    if (next === joined) break;
    joined = next;
  }
  return joined;
};

/** Codes go first and wrapped lines are joined: either inside a key would keep it from being recognised. */
const terminalText = (output: unknown): string | undefined =>
  typeof output === 'string' ? text(joinWrapped(output.replace(TERMINAL_CODES, '').replace(/ \r(?!\n)/g, ' \n').replace(/\r\n?/g, '\n'))) : undefined;

/**
 * The agent session tools (createSessionTools): workers, shells and the pane
 * grid. A failure returns null, for the generic card that shows its error.
 */
export const sessionToolRenderers: Record<string, ToolRenderer> = {
  list_sessions: ({ parsedOutput }) => {
    if (parsedOutput.success !== true) return null;
    const shells = list(parsedOutput.shells);
    const others = [...list(parsedOutput.otherWorkspaces), ...list(parsedOutput.sharedWorkspaces)];
    const here = parsedOutput.workspaceId ? describeWorkspace(parsedOutput) : 'This conversation has no session yet.';
    const content = [
      here,
      shells.length > 0 && lines('Shells', ...shells.map(describeShell)),
      ...others.map(describeWorkspace),
    ].filter(Boolean).join('\n\n');
    return block('Sessions', content);
  },

  spawn_session: ({ parsedInput, parsedOutput }) => {
    if (parsedOutput.success !== true) return null;
    const warnings = Array.isArray(parsedOutput.toolSurfaceWarnings) ? parsedOutput.toolSurfaceWarnings.flatMap((warning) => text(warning) ?? []) : [];
    return (
      <>
        <ActionResultRenderer
          actionType="create"
          success
          title={text(parsedOutput.name) ?? text(parsedInput?.name)}
          message={text(parsedOutput.reply) ? undefined : 'The worker is running.'}
        />
        {block('Task', text(parsedInput?.prompt))}
        {block('Reply', text(parsedOutput.reply))}
        {block('Warnings', warnings.length > 0 ? warnings.join('\n') : undefined)}
      </>
    );
  },

  send_session: ({ parsedInput, parsedOutput }) => {
    if (parsedOutput.success !== true) return null;
    return (
      <>
        {block('Message sent', text(parsedInput?.input))}
        {block('Reply', text(parsedOutput.reply))}
      </>
    );
  },

  read_session: ({ parsedOutput }) => {
    if (parsedOutput.success !== true || !Array.isArray(parsedOutput.messages)) return null;
    const transcript = list(parsedOutput.messages)
      .map((message) => lines(`${ROLES[String(message.role)] ?? String(message.role)}${message.pending === true ? ' (still writing)' : ''}:`, text(message.content)))
      .join('\n\n');
    return block(text(parsedOutput.name) ?? 'Session', transcript === '' ? 'No messages yet.' : transcript);
  },

  kill_session: ({ parsedOutput }) => {
    if (parsedOutput.success !== true) return null;
    return <ActionResultRenderer actionType="update" success title="Worker" message="Stopped. Its conversation is kept." />;
  },

  spawn_shell: ({ parsedOutput }) => {
    if (parsedOutput.success !== true) return null;
    const where = environmentOf(parsedOutput);
    return <ActionResultRenderer actionType="create" success title={text(parsedOutput.name) ?? 'Shell'} message={where ? `On ${where}` : undefined} />;
  },

  send_shell: ({ parsedInput, parsedOutput }) => {
    if (parsedOutput.success !== true) return null;
    const where = environmentOf(parsedOutput);
    const typed = typeof parsedInput?.keystrokes === 'string' ? parsedInput.keystrokes : '';
    const keys = controlKeys(typed);
    return (
      <ActionResultRenderer
        actionType="update"
        success
        title={where ? `Shell on ${where}` : 'Shell'}
        message={keys ? `Pressed ${keys}.` : `Typed into the shell${/[\r\n]$/.test(typed) ? ' and pressed Enter' : ''}. The text is hidden, because it can be a password.`}
      />
    );
  },

  read_shell: ({ parsedOutput }) => {
    if (parsedOutput.success !== true) return null;
    const name = text(parsedOutput.name) ?? 'Shell';
    return block(parsedOutput.live === false ? `${name} (not running)` : name, terminalText(parsedOutput.output) ?? 'No output yet.');
  },

  kill_shell: ({ parsedOutput }) => {
    if (parsedOutput.success !== true) return null;
    return <ActionResultRenderer actionType="delete" success title="Shell" message={parsedOutput.killed === false ? 'It was already closed.' : undefined} />;
  },

  list_panes: ({ parsedOutput }) => {
    if (parsedOutput.success !== true || !Array.isArray(parsedOutput.nodes)) return null;
    return block('Pane layout', describePanes(list(parsedOutput.nodes)) || (parsedOutput.nodes.length === 0 ? 'No panes are open.' : 'The layout could not be read.'));
  },

  resize_pane: layoutChange('update', ({ size }) => `Resized a pane to ${percent(size) ?? 'a new size'} of its container.`),
  move_pane: layoutChange('move', ({ toIndex }) => (typeof toIndex === 'number' ? `Moved a pane to position ${toIndex + 1}.` : 'Moved a pane to the end of its container.')),
  close_pane: layoutChange('remove', () => 'Closed a pane. What it showed is kept.'),
  arrange_panes: layoutChange('update', ({ nodeIds }) => (Array.isArray(nodeIds) ? `Put ${nodeIds.length} ${nodeIds.length === 1 ? 'pane' : 'panes'} in a new order.` : 'Reordered the panes.')),
};
