/**
 * Session environment prompt: the "where does this session run" block, built
 * fresh every turn and carried in the VOLATILE turn context
 * (prompt-assembly.ts), never the stable system prompt. A local machine's
 * connection, its paused state and its server policy all change between turns,
 * and putting them in the stable prefix would break provider prompt caches.
 *
 * Why it exists: a session started IN an environment runs its own sandbox
 * there. The conversation-id address routes through the session row to that
 * environment's machine, which for a LOCAL env is the person's own computer.
 * Without this block the model learned that only by guessing, and the
 * directory (until the same change) told it the opposite.
 *
 * Pure: everything is handed in already resolved, and the output is
 * byte-identical for the same input.
 */

import type { GrantOp } from '@pagespace/lib/env-bridge/grant';

export interface SessionEnvironmentPromptInput {
  /** The conversation's own id: the address that runs in this environment. */
  readonly conversationId: string;
  readonly name: string;
  readonly substrate: 'sprite' | 'local';
  /** LOCAL only: the machine's label. */
  readonly machineLabel: string | null;
  /** LOCAL only: the bridge connection. `null` for a cloud env (a Sprite wakes on demand). */
  readonly connection: 'connecting' | 'connected' | 'disconnected' | null;
  /** LOCAL only: the owner pressed Stop, so nothing will be signed until Resume. */
  readonly paused: boolean;
  /** LOCAL only: what PageSpace may ask this machine to do. `null` for a cloud env. */
  readonly allowedOps: readonly GrantOp[] | null;
}

const OP_WORDS: Record<GrantOp, string> = {
  fs_read: 'read files',
  fs_write: 'write files',
  exec: 'run commands',
  pty_open: 'open terminals',
};

export function describeOps(ops: readonly GrantOp[]): string {
  if (ops.length === 0) return 'nothing yet: its owner has not allowed any operation';
  return ops.map((op) => OP_WORDS[op]).join(', ');
}

export function buildSessionEnvironmentPrompt(input: SessionEnvironmentPromptInput): string {
  const address = `Omit environmentId to use it, or address it explicitly with environmentId "${input.conversationId}" (this conversation's own id, also listed first by list_environments).`;

  if (input.substrate === 'sprite') {
    return [
      'SESSION ENVIRONMENT:',
      `- This session runs in the cloud environment "${input.name}", a persistent PageSpace sandbox whose files survive between sessions.`,
      `- ${address}`,
    ].join('\n');
  }

  const machine = input.machineLabel !== null && input.machineLabel !== input.name ? ` (machine "${input.machineLabel}")` : '';
  const lines = [
    'SESSION ENVIRONMENT:',
    `- This session runs on the person's OWN COMPUTER: the local environment "${input.name}"${machine}. It is not a cloud sandbox. Commands and file operations happen on their real machine, as them.`,
    `- ${address}`,
    `- Allowed here: ${describeOps(input.allowedOps ?? [])}. Anything else is refused by PageSpace before it reaches the machine.`,
    "- Paths: commands start in the folder the owner allowed (the first root in the machine's policy file), and tool paths are relative to it; `/workspace` in a tool path means that folder. Inside a shell command, use relative paths or `pwd` — there is no /workspace directory on this computer.",
    "- The machine's own policy file also limits which folders and commands are allowed, and may ask its owner to approve a request.",
  ];
  if (input.paused) {
    lines.push('- The owner has PAUSED this environment: nothing will run until they resume it. Tell them so rather than retrying.');
  } else if (input.connection !== 'connected') {
    lines.push(
      `- The machine is ${input.connection ?? 'disconnected'} right now. If a call fails because it is not connected, ask the person to run \`pagespace env connect\` on it.`,
    );
  }
  return lines.join('\n');
}
