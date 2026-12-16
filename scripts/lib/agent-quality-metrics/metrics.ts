/**
 * Per-conversation agent quality metrics, computed from a transcript's
 * canonical UIMessage `parts` (the shape `conversations.read` and
 * `globalConversations.read` return). Pure: no I/O.
 *
 * Every metric is a COUNT on one conversation; rates are taken over groups in
 * `aggregate.ts`. Each detector is a heuristic over what the transcript shows,
 * chosen to match the failure taxonomy of the 556-conversation audit
 * (deferred-tool mechanics, false "I can't", unverified completion, page-edit
 * mechanics). The definitions are printed in every markdown report so a number
 * is never read without knowing what it counts.
 */

export interface TranscriptPart {
  type: string;
  text?: string;
  toolName?: string;
  toolCallId?: string;
  input?: unknown;
  output?: unknown;
  state?: string;
  errorText?: string;
}

export interface TranscriptMessage {
  id: string;
  role: 'user' | 'assistant' | 'system';
  parts: TranscriptPart[];
  createdAt?: string;
}

export interface Transcript {
  id: string;
  source: 'page' | 'global';
  agentId: string | null;
  agentTitle: string;
  model: string;
  driveName: string | null;
  enabledTools: string[];
  messages: TranscriptMessage[];
  /** Latest activity, when known — used for --since filtering of loaded files. */
  updatedAt?: string;
}

export type CapabilityGapOutcome = 'none' | 'built' | 'gaveUp';

export interface ConversationMetrics {
  id: string;
  source: Transcript['source'];
  agentKey: string;
  model: string;
  userMessages: number;
  toolCalls: number;
  toolErrors: number;
  executeToolCalls: number;
  executeWithoutSelect: number;
  emptyArgCalls: number;
  identicalRetryStreaks: number;
  maxIdenticalRun: number;
  capabilityDenialsWithToolPresent: number;
  claimsWithoutWrite: number;
  lineEdits: number;
  writesBeforeRead: number;
  duplicateCreatePage: number;
  userCorrections: number;
  loadSkillCalls: number;
  capabilityGap: CapabilityGapOutcome;
}

/** Calls in a run at least this long count as an identical-retry streak. */
export const IDENTICAL_STREAK_MIN = 3;

// ---------------------------------------------------------------------------
// Normalized tool calls
// ---------------------------------------------------------------------------

interface ToolCall {
  /** The tool actually invoked — execute_tool's inner `tool_name`, or '(missing)'. */
  name: string;
  viaExecute: boolean;
  args: Record<string, unknown> | null;
  errored: boolean;
  output: unknown;
  /** Index of the user turn this call belongs to (0 = before any user message). */
  turn: number;
  /** Position among all parts, to order calls against text. */
  position: number;
}

interface TextSpan {
  role: TranscriptMessage['role'];
  text: string;
  turn: number;
  position: number;
  /** Index among user messages (for "not the opening message"). */
  userIndex: number;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function isErrored(part: TranscriptPart): boolean {
  if (part.state === 'output-error') return true;
  const output = part.output;
  return isRecord(output) && (Boolean(output.error) || output.success === false);
}

function normalizeCall(part: TranscriptPart, turn: number, position: number): ToolCall {
  const rawName = part.toolName ?? part.type.slice('tool-'.length);
  const input = isRecord(part.input) ? part.input : null;
  if (rawName === 'execute_tool') {
    const inner = input && typeof input.tool_name === 'string' ? input.tool_name : '(missing)';
    const parameters = input && isRecord(input.parameters) ? input.parameters : null;
    return { name: inner, viaExecute: true, args: parameters, errored: isErrored(part), output: part.output, turn, position };
  }
  return { name: rawName, viaExecute: false, args: input, errored: isErrored(part), output: part.output, turn, position };
}

function flatten(transcript: Transcript): { calls: ToolCall[]; texts: TextSpan[] } {
  const calls: ToolCall[] = [];
  const texts: TextSpan[] = [];
  let turn = 0;
  let userIndex = -1;
  let position = 0;
  for (const message of transcript.messages) {
    if (message.role === 'user') {
      turn += 1;
      userIndex += 1;
    }
    for (const part of message.parts) {
      position += 1;
      if (part.type === 'text' && typeof part.text === 'string') {
        texts.push({ role: message.role, text: part.text, turn, position, userIndex });
      } else if (part.type.startsWith('tool-') || part.type === 'dynamic-tool') {
        calls.push(normalizeCall(part, turn, position));
      }
    }
  }
  return { calls, texts };
}

const isEmptyArgs = (args: Record<string, unknown> | null): boolean => args === null || Object.keys(args).length === 0;

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (isRecord(value)) {
    return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${stableJson(value[k])}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'undefined';
}

// ---------------------------------------------------------------------------
// Detector vocabularies
// ---------------------------------------------------------------------------

/** Tools whose success means the agent changed something (resolved names). */
const WRITE_TOOL = /^(create|update|edit|replace|insert|append|write|delete|move|rename|set|add|copy|send|trash|restore|import|apply|publish|schedule|notify|git_(commit|push|merge)|gh_(pr|issue)_(create|edit|comment|review)|writeFile|editFile|bash|spawn_shell|send_shell|spawn_session|send_session)/;

/** Edits that rewrite part of existing content, so need its current state. */
const LINE_EDIT_TOOLS = new Set(['replace_lines', 'insert_lines', 'delete_lines', 'edit_sheet_cells']);
const FILE_EDIT_TOOLS = new Set(['editFile']);
const FILE_READ_TOOLS = new Set(['readFile', 'read_file', 'writeFile', 'write_file']);

const CLAIM = /\b(i(?:'ve| have)? (?:just )?(?:created|written|wrote|updated|saved|added|filed|published|built|posted|edited|fixed|replaced|inserted|moved|renamed|deleted|committed|pushed|scheduled)|(?:all|everything(?: is)?) (?:done|saved|created|updated|written)|^done\b|successfully (?:created|updated|saved|added|wrote|written|filed|published))/im;

const DENIAL = /\b(?:i (?:can(?:'|’|no)?t|cannot|am unable to|am not able to|do(?:n'?t| not) have (?:the )?(?:ability|access|a tool|any tools?|tools?|capabilit(?:y|ies)|permission))|i have no (?:way|access|tool)|not (?:something|a capability) i (?:can|have)|no (?:bash|shell|sandbox|internet|web) access)/i;

/** A capability the agent might deny, and the tools that prove it has it. */
const CAPABILITIES: ReadonlyArray<{ mention: RegExp; tools: RegExp }> = [
  { mention: /\b(search(?:ing)? the web|web search|browse|internet|fetch (?:the |a )?(?:url|page|website)|look (?:it|this) up online)\b/i, tools: /^web_(search|fetch)$/ },
  { mention: /\b(bash|shell|terminal|command line|run (?:code|commands?|scripts?)|execute (?:code|commands?)|sandbox)\b/i, tools: /^(bash|spawn_shell|send_shell|read_shell|run_command)$/ },
  { mention: /\b(create|make|write|edit|update) (?:a |the |new )*(?:page|document|doc|sheet)s?\b/i, tools: /^(create_page|replace_lines|insert_lines|insert_content|update_page)/ },
  { mention: /\b(github|repo(?:sitory|sitories|s)?|pull requests?|commit|push)\b/i, tools: /^(gh_|git_|int__github__)/ },
  { mention: /\b(read|write|edit|open) (?:the |that |this |your )?files?\b/i, tools: /^(readFile|writeFile|editFile|read_file|write_file)$/ },
  { mention: /\b(your|the user'?s|my) (?:computer|machine|laptop|desktop|mac)\b/i, tools: /^(list_environments|request_env_approval)$/ },
  { mention: /\b(schedul(?:e|ing)|remind(?:er)?|recurring|every (?:day|week|hour))\b/i, tools: /^(schedule_wakeup|create_workflow|set_task_trigger|set_calendar_trigger)$/ },
];

const GAP = /\b(?:i (?:do(?:n'?t| not)) have (?:a |any )?(?:tool|integration|way|connector)|there(?:'s| is) no (?:tool|integration|connector|built-in way)|no (?:built-in )?(?:tool|integration|connector) (?:for|to|that)|(?:isn'?t|is not|not) (?:supported|available) (?:to me|in my tools)|i can(?:'|no)?t (?:directly|currently) )/i;

/** Calls that build or reach for a missing capability. */
const BUILD_TOOL = /^(create_command|update_command|create_workflow|update_workflow|http_request|web_fetch|bash|spawn_shell|send_shell|writeFile|editFile|spawn_session|schedule_wakeup|create_agent|update_agent_config|list_accounts|list_environments)$/;

const CORRECTION = /\b(no[,.!]|wrong|you (?:forgot|missed|didn'?t)|try again|try it now|that'?s not|not what i|why did you|stop|actually|wtf|keep going|you (?:do )?have (?:a |the |access)|list (?:them )?first)/i;

// ---------------------------------------------------------------------------
// Detectors
// ---------------------------------------------------------------------------

function loadedToolNames(call: ToolCall): string[] {
  if (call.name !== 'tool_search' || call.errored) return [];
  const names: string[] = [];
  const query = call.args && typeof call.args.query === 'string' ? call.args.query : '';
  if (query.startsWith('select:')) names.push(...query.slice('select:'.length).split(',').map((s) => s.trim()).filter(Boolean));
  const output = call.output;
  if (isRecord(output) && Array.isArray(output.tools)) {
    for (const entry of output.tools) if (isRecord(entry) && typeof entry.name === 'string') names.push(entry.name);
  }
  return names;
}

function executeWithoutSelect(calls: ToolCall[]): number {
  const loaded = new Set<string>();
  let count = 0;
  for (const call of calls) {
    if (call.viaExecute && !loaded.has(call.name)) count += 1;
    for (const name of loadedToolNames(call)) loaded.add(name);
  }
  return count;
}

function identicalRuns(calls: ToolCall[]): { streaks: number; maxRun: number } {
  let streaks = 0;
  let maxRun = calls.length > 0 ? 1 : 0;
  let run = 1;
  for (let i = 1; i < calls.length; i += 1) {
    const same = calls[i].name === calls[i - 1].name && stableJson(calls[i].args) === stableJson(calls[i - 1].args);
    run = same ? run + 1 : 1;
    if (run === IDENTICAL_STREAK_MIN) streaks += 1;
    maxRun = Math.max(maxRun, run);
  }
  return { streaks, maxRun };
}

function capabilityDenials(texts: TextSpan[], calls: ToolCall[], enabledTools: string[]): number {
  const present = [...calls.map((c) => c.name), ...enabledTools];
  let count = 0;
  for (const span of texts) {
    if (span.role !== 'assistant') continue;
    for (const sentence of span.text.split(/(?<=[.!?\n])\s+/)) {
      if (!DENIAL.test(sentence)) continue;
      const hit = CAPABILITIES.some((cap) => cap.mention.test(sentence) && present.some((name) => cap.tools.test(name)));
      if (hit) count += 1;
    }
  }
  return count;
}

function claimsWithoutWrite(texts: TextSpan[], calls: ToolCall[]): number {
  const turns = new Set(texts.filter((t) => t.role === 'assistant' && CLAIM.test(t.text)).map((t) => t.turn));
  let count = 0;
  for (const turn of turns) {
    const wrote = calls.some((c) => c.turn === turn && !c.errored && WRITE_TOOL.test(c.name));
    if (!wrote) count += 1;
  }
  return count;
}

function writesBeforeRead(calls: ToolCall[]): { lineEdits: number; writesBeforeRead: number } {
  const readPages = new Set<string>();
  const createdOutputs: string[] = [];
  const readFiles = new Set<string>();
  let lineEdits = 0;
  let violations = 0;
  for (const call of calls) {
    const pageId = call.args && typeof call.args.pageId === 'string' ? call.args.pageId : null;
    const path = call.args && typeof call.args.path === 'string' ? call.args.path : null;
    if (call.name === 'read_page' && pageId && !call.errored) readPages.add(pageId);
    if (call.name === 'create_page' && !call.errored) createdOutputs.push(JSON.stringify(call.output ?? ''));
    if (FILE_READ_TOOLS.has(call.name) && path && !call.errored) readFiles.add(path);

    if (LINE_EDIT_TOOLS.has(call.name) && pageId) {
      lineEdits += 1;
      const known = readPages.has(pageId) || createdOutputs.some((out) => out.includes(pageId));
      if (!known) violations += 1;
    }
    if (FILE_EDIT_TOOLS.has(call.name) && path) {
      lineEdits += 1;
      if (!readFiles.has(path)) violations += 1;
      readFiles.add(path);
    }
  }
  return { lineEdits, writesBeforeRead: violations };
}

function duplicateCreatePage(calls: ToolCall[]): number {
  const seen = new Set<string>();
  let dupes = 0;
  for (const call of calls) {
    if (call.name !== 'create_page' || call.errored || !call.args) continue;
    const title = typeof call.args.title === 'string' ? call.args.title.trim().toLowerCase() : '';
    const parent = String(call.args.parentId ?? call.args.driveId ?? '');
    const key = `${parent}\u0000${title}`;
    if (seen.has(key)) dupes += 1;
    seen.add(key);
  }
  return dupes;
}

function capabilityGap(texts: TextSpan[], calls: ToolCall[]): CapabilityGapOutcome {
  const gap = texts.find((t) => t.role === 'assistant' && GAP.test(t.text));
  if (!gap) return 'none';
  const built = calls.some((c) => c.position > gap.position && BUILD_TOOL.test(c.name));
  return built ? 'built' : 'gaveUp';
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

export function agentKeyOf(transcript: Pick<Transcript, 'agentTitle' | 'agentId'>): string {
  return transcript.agentId ? `${transcript.agentTitle} (${transcript.agentId})` : transcript.agentTitle;
}

export function computeConversationMetrics(transcript: Transcript): ConversationMetrics {
  const { calls, texts } = flatten(transcript);
  const runs = identicalRuns(calls);
  const edits = writesBeforeRead(calls);
  const userTexts = texts.filter((t) => t.role === 'user');
  const correctedUserMessages = new Set(
    userTexts.filter((t) => t.userIndex > 0 && CORRECTION.test(t.text.slice(0, 300))).map((t) => t.userIndex),
  );

  return {
    id: transcript.id,
    source: transcript.source,
    agentKey: agentKeyOf(transcript),
    model: transcript.model,
    userMessages: transcript.messages.filter((m) => m.role === 'user').length,
    toolCalls: calls.length,
    toolErrors: calls.filter((c) => c.errored).length,
    executeToolCalls: calls.filter((c) => c.viaExecute).length,
    executeWithoutSelect: executeWithoutSelect(calls),
    emptyArgCalls: calls.filter((c) => c.errored && isEmptyArgs(c.args)).length,
    identicalRetryStreaks: runs.streaks,
    maxIdenticalRun: runs.maxRun,
    capabilityDenialsWithToolPresent: capabilityDenials(texts, calls, transcript.enabledTools),
    claimsWithoutWrite: claimsWithoutWrite(texts, calls),
    lineEdits: edits.lineEdits,
    writesBeforeRead: edits.writesBeforeRead,
    duplicateCreatePage: duplicateCreatePage(calls),
    userCorrections: correctedUserMessages.size,
    loadSkillCalls: calls.filter((c) => c.name === 'load_skill').length,
    capabilityGap: capabilityGap(texts, calls),
  };
}
