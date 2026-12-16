/**
 * The turn-one map of an agent's reach.
 *
 * Why it exists: an audit of 556 real agent conversations found agents fall
 * short mainly because they lack a world model of what PageSpace gives them.
 * They say "I can't" about tools they hold, and no ordinary chat was ever told
 * that the person's own computer might be within reach. The tool list and
 * deferred catalog are flat names. This adds one short index of the KINDS of
 * things the agent can touch, which tool reaches each, and where to go deeper.
 *
 * Two halves, split by how often they change, so the prompt cache survives:
 *
 * - `buildReachMapPrompt` is STABLE. It depends only on the agent's tool set,
 *   its surface and the deployment's local-environments switch, so it lives
 *   in the system prompt next to the skill catalog.
 * - `buildComputersPrompt` is VOLATILE. The person's machines, whether each
 *   is connected or paused, and whether this assistant may use it change
 *   between turns, so it rides the turn context on the last user message.
 *
 * Only the person's own assistant (the Global Assistant or Imago, surface
 * `global`) may reach their computers (`conversationMayReachPersistentEnvironments`).
 * A page agent reaches one only when its session was started on it, and the
 * SESSION ENVIRONMENT block says so. The map says the same, so neither kind of
 * agent promises reach it does not have.
 *
 * Pure: everything is handed in already resolved. Same input, same bytes.
 */

import type { GrantOp } from '@pagespace/lib/env-bridge/grant';
import { ADDRESSED_SANDBOX_TOOL_NAMES } from '../tools/sandbox-tools';
import { describeOps } from './session-environment-prompt';

// ─── Stable half ─────────────────────────────────────────────────────────────

export interface ReachMapPromptInput {
  /** The tools the agent can actually reach this conversation. */
  readonly allowedToolNames: readonly string[];
  /** `global` = the person's own assistant (Global Assistant or Imago); `page` = a page agent. */
  readonly surface: 'global' | 'page';
  /** `LOCAL_ENVS_ENABLED`: whether personal computers can be enrolled on this deployment at all. */
  readonly localEnvsEnabled: boolean;
}

const WORKSPACE_TOOLS = ['list_drives', 'list_pages', 'read_page', 'create_page', 'search_pages', 'regex_search', 'glob_search'];
const WEB_TOOLS = ['web_search', 'web_fetch'];
const SESSION_TOOLS = ['spawn_session', 'list_sessions', 'send_session', 'read_session'];
const AGENT_TOOLS = ['list_agents', 'multi_drive_list_agents'];

/** The person's assistant can reach their computers through the YOUR COMPUTERS block. */
const ASSISTANT_COMPUTERS_LINE =
  "• Their computers: the person's own enrolled machines are listed under YOUR COMPUTERS in the turn context, with their state. Pass a listed environmentId to bash/readFile/writeFile/editFile to work on that machine, as them.";

/** A page agent cannot: say what it can do instead, so "do X on my computer" is answered rather than refused blankly. */
const PAGE_AGENT_COMPUTERS_LINE =
  "• Their computers: you cannot reach the person's own computers from this agent, unless SESSION ENVIRONMENT says this session runs on one. If they ask for something on their machine, tell them their own assistant (Imago or the Global Assistant) can do it once the computer is connected, or that they can start a session on that computer from the sidebar.";

const CLOSING_RULE =
  "Before saying you can't: check this map and tool_search. If a piece is missing, build it (a script in the sandbox, an API call, a scheduled workflow) and save it for reuse.";

/**
 * The stable YOUR REACH block, or `''` when the agent holds nothing it lists.
 * Every line is gated on the agent holding a tool that line names, so a
 * capability its owner switched off is never described. Telling an agent it has
 * a tool it lacks invites it to fail a turn.
 */
export function buildReachMapPrompt(input: ReachMapPromptInput): string {
  const tools = new Set(input.allowedToolNames);
  const has = (name: string) => tools.has(name);
  const any = (names: readonly string[]) => names.some(has);
  const anyPrefix = (prefix: string) => input.allowedToolNames.some((name) => name.startsWith(prefix));
  const pick = (names: readonly string[]) => names.filter(has).join('/');

  const hasAddressed = any(ADDRESSED_SANDBOX_TOOL_NAMES);
  const hasSandbox = hasAddressed || has('spawn_shell');
  // The same execution predicate as system-prompt.ts: bash, or a shell it can type into.
  // File tools alone, or a shell it cannot send to, run nothing.
  const canExecute = has('bash') || (has('spawn_shell') && has('send_shell'));
  const canCallServices = any(['http_request', 'ssh_exec']);
  const canDelegate = any(['spawn_session', 'send_session']);

  const schedulingParts = [
    any(['schedule_wakeup', 'watch']) && `${pick(['schedule_wakeup', 'watch'])} to come back later or when something changes`,
    any(['set_task_trigger', 'set_calendar_trigger']) && `${pick(['set_task_trigger', 'set_calendar_trigger'])} to run on a task or event`,
    has('create_workflow') && 'create_workflow for recurring runs',
  ].filter(Boolean);

  const deeperParts = [
    has('load_skill') && 'load_skill for a playbook (see SKILLS)',
    has('tool_search') && 'tool_search to find and load any deferred tool',
  ].filter(Boolean);

  const lines = [
    any(WORKSPACE_TOOLS) &&
      '• Workspace: drives, pages (documents, sheets, canvases, files, tasks, channels, agents), search, and everything in them you have permission for.',
    any(WEB_TOOLS) && `• Web: ${pick(WEB_TOOLS)} for anything public.`,
    hasSandbox &&
      `• Cloud sandbox: a Linux machine (${pick([...ADDRESSED_SANDBOX_TOOL_NAMES, 'spawn_shell', 'send_shell'])}) ${canExecute
        ? 'to run code, install packages, write scripts and process files. Use it to do what no tool does directly.'
        : 'whose files you can read and write.'} (SESSION ENVIRONMENT, when present, says where this session's own machine really is.)`,
    (anyPrefix('git_') || anyPrefix('gh_')) && '• GitHub: git_*/gh_* tools, which carry the person\'s connected GitHub auth.',
    anyPrefix('browser_') && '• Browser: browser_* tools drive a real web browser for sites with no API.',
    any(['http_request', 'list_accounts', 'ssh_exec']) &&
      `• Accounts & APIs: ${pick(['list_accounts', 'http_request', 'ssh_exec'])} ${canCallServices
        ? "to call services with the person's saved credentials."
        : 'to see which service accounts the person has saved.'}`,
    anyPrefix('int__') && '• Integrations: the int__* tools act in services the person connected.',
    input.localEnvsEnabled && hasAddressed && (input.surface === 'global' ? ASSISTANT_COMPUTERS_LINE : PAGE_AGENT_COMPUTERS_LINE),
    any([...SESSION_TOOLS, ...AGENT_TOOLS]) &&
      `• Agents & sessions: ${pick([...SESSION_TOOLS, ...AGENT_TOOLS])} ${canDelegate
        ? 'to delegate work or run things in parallel.'
        : 'to find agents and sessions and see what they are doing.'}`,
    schedulingParts.length > 0 && `• Scheduling: ${schedulingParts.join('; ')}.`,
    has('create_command') && '• Save what you build: create_command stores a procedure you worked out as a reusable skill for next time.',
    deeperParts.length > 0 && `• Go deeper: ${deeperParts.join('; ')}.`,
  ].filter((line): line is string => typeof line === 'string');

  if (lines.length === 0) return '';
  const closing = has('tool_search') ? CLOSING_RULE : CLOSING_RULE.replace(' and tool_search', '');
  return ['', '', "YOUR REACH (what you can act on, and how):", ...lines, closing].join('\n');
}

// ─── Volatile half ───────────────────────────────────────────────────────────

/** One of the person's own computers, as the server knows it this turn. */
export interface ComputerFact {
  /** The environment id: the address bash/readFile/writeFile/editFile take. */
  readonly id: string;
  /** The machine's human label. */
  readonly label: string;
  /** False while the machine has not finished `pagespace env enroll`. */
  readonly enrolled: boolean;
  readonly connection: 'connecting' | 'connected' | 'disconnected';
  /** The owner pressed Stop: nothing is signed until Resume. */
  readonly paused: boolean;
  /** What PageSpace may ask this machine to do. */
  readonly allowedOps: readonly GrantOp[];
  /** Whether THIS assistant may use it (the same reach decision list_environments makes). */
  readonly reachable: boolean;
}

export interface ComputersPromptInput {
  readonly computers: readonly ComputerFact[];
  /** The environment this session is bound to, if any. SESSION ENVIRONMENT covers it, so it is left out here. */
  readonly boundEnvId: string | null;
}

/** The most computers listed by name. The rest are counted and left to list_environments. */
export const COMPUTERS_LIST_LIMIT = 8;

const CONNECT_STEPS =
  'open Settings → Local environments and press "Connect this computer" (PageSpace Desktop pairs it in one step), or install the PageSpace CLI and run the pagespace env enroll and pagespace env connect commands that page shows them (copy them exactly: they carry the enrollment id, code and host)';

const NO_COMPUTERS = [
  "YOUR COMPUTERS: none. The person has not connected a computer of their own, or none is switched on for you.",
  `If they ask you to do something on their computer, tell them how to connect one: ${CONNECT_STEPS}. If the task does not need their machine, offer to do it in your cloud sandbox instead.`,
].join('\n');

function usable(computer: ComputerFact): boolean {
  return computer.reachable && computer.enrolled && !computer.paused && computer.connection === 'connected';
}

function describeComputer(computer: ComputerFact): string {
  const name = `"${computer.label}"`;
  if (!computer.enrolled) {
    return `${name}: awaiting enrollment. They finish it by copying the pagespace env enroll and pagespace env connect commands from the computer's settings and running them on it.`;
  }
  if (!computer.reachable) {
    return `${name}: not available to you. Its owner has not turned on "Let your assistants use this machine" for it (Settings → Local environments → open in drive settings), or has cut this assistant off from it.`;
  }
  if (computer.paused) {
    return `${name}: stopped by its owner. Nothing runs until they press Resume. Tell them, and do not retry.`;
  }
  if (computer.connection !== 'connected') {
    return `${name}: ${computer.connection === 'connecting' ? 'still connecting' : 'not connected'}. If a call fails, ask them to open PageSpace Desktop there, or copy its pagespace env connect command from the computer's settings and run it again. environmentId "${computer.id}".`;
  }
  const ops = computer.allowedOps.length === 0
    ? 'nothing is allowed yet (they choose an access level in its settings)'
    : `can ${describeOps(computer.allowedOps)}`;
  return `${name}: connected; ${ops}. environmentId "${computer.id}".`;
}

/**
 * The volatile YOUR COMPUTERS block for the person's own assistant, or `''`
 * when the only computer is the one this session already runs on.
 * Ids are given only for computers this assistant may reach, and they come from
 * the same reach decision as list_environments, so the agent never sees an
 * address it would be refused.
 */
export function buildComputersPrompt(input: ComputersPromptInput): string {
  const others = input.computers.filter((computer) => computer.id !== input.boundEnvId);
  if (others.length === 0) return input.computers.length > 0 ? '' : NO_COMPUTERS;

  // Usable first, then by label and id, so the bytes depend on the facts and not on the store's row order.
  const ordered = [...others].sort((a, b) =>
    Number(usable(b)) - Number(usable(a)) || a.label.localeCompare(b.label, 'en', { numeric: true }) || a.id.localeCompare(b.id),
  );
  const shown = ordered.slice(0, COMPUTERS_LIST_LIMIT);
  const omitted = ordered.length - shown.length;

  const lines = [
    "YOUR COMPUTERS (the person's own machines enrolled in PageSpace):",
    ...shown.map((computer) => `- ${describeComputer(computer)}`),
  ];
  if (omitted > 0) lines.push(`- (${omitted} more not listed. Call list_environments for every machine you can use.)`);
  if (others.some(usable)) {
    lines.push(
      "Work runs on their real machine, as them, not in a sandbox. Its own policy may limit folders and commands or ask them to approve a request. Use the label, not the id, when you talk to them.",
    );
  } else {
    lines.push('None is usable right now. If they ask for something on their computer, tell them which step above is missing rather than retrying. To add a different computer they press "Connect this computer" in Settings → Local environments.');
  }
  return lines.join('\n');
}
