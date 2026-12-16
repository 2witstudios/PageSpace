import { describe, it, expect } from 'vitest';
import type { UIMessage } from 'ai';
import {
  buildExperienceNudge,
  CAPTURE_MIN_TOOL_CALLS,
  REFINE_MIN_ERRORS,
} from '../experience-nudge';

type Part = UIMessage['parts'][number];

let callSeq = 0;
function toolPart(name: string, input: Record<string, unknown> = {}, opts: { error?: boolean; output?: unknown } = {}): Part {
  callSeq += 1;
  const base = { type: `tool-${name}`, toolCallId: `call-${callSeq}`, input };
  return (opts.error
    ? { ...base, state: 'output-error', errorText: 'boom' }
    : { ...base, state: 'output-available', output: opts.output ?? { success: true } }) as unknown as Part;
}

function viaExecute(toolName: string, parameters: Record<string, unknown> = {}, opts: { error?: boolean; output?: unknown } = {}): Part {
  return toolPart('execute_tool', { tool_name: toolName, parameters }, opts);
}

function text(t: string): Part {
  return { type: 'text', text: t } as Part;
}

function user(t = 'hi'): UIMessage {
  return { id: `u-${callSeq++}`, role: 'user', parts: [text(t)] };
}

function assistant(parts: Part[]): UIMessage {
  return { id: `a-${callSeq++}`, role: 'assistant', parts };
}

function workTurn(count: number, extra: Part[] = []): UIMessage {
  const parts: Part[] = [];
  for (let i = 0; i < count; i++) parts.push(toolPart('read_page', { pageId: `p${i}` }));
  return assistant([...parts, ...extra, text('Done — the report is on page X.')]);
}

const USER_SKILL_LOAD_OUTPUT =
  '<skill_instructions name="weekly-report">steps</skill_instructions>\n\n' +
  'SKILL SOURCE: This is the user\'s personal skill /weekly-report, stored on page "Weekly report" (pageId: skillpage1, commandId: cmd1). ...';

describe('buildExperienceNudge — capture', () => {
  it('nudges to offer saving a skill after a long successful turn', () => {
    const nudge = buildExperienceNudge([user(), workTurn(CAPTURE_MIN_TOOL_CALLS), user('thanks')]);
    expect(nudge).toContain('EXPERIENCE CHECK');
    expect(nudge).toContain(`${CAPTURE_MIN_TOOL_CALLS} tool calls`);
    expect(nudge).toContain('load_skill("skill-authoring")');
    expect(nudge).toMatch(/offer/i);
  });

  it('stays silent after a short turn', () => {
    expect(buildExperienceNudge([user(), workTurn(CAPTURE_MIN_TOOL_CALLS - 1), user()])).toBe('');
  });

  it('does not count discovery calls (tool_search, load_skill, finish) as work', () => {
    const discovery: Part[] = [];
    for (let i = 0; i < 10; i++) discovery.push(toolPart('tool_search', { query: 'x' }));
    discovery.push(toolPart('finish'));
    expect(buildExperienceNudge([user(), assistant([...discovery, text('ok')]), user()])).toBe('');
  });

  it('counts the real tool behind execute_tool', () => {
    const parts: Part[] = [];
    for (let i = 0; i < CAPTURE_MIN_TOOL_CALLS; i++) parts.push(viaExecute('http_request', { accountId: 'a' }));
    expect(buildExperienceNudge([user(), assistant([...parts, text('done')]), user()])).toContain('EXPERIENCE CHECK');
  });

  it('stays silent when the turn already saved or updated a skill', () => {
    const saved = workTurn(CAPTURE_MIN_TOOL_CALLS + 2, [viaExecute('create_command', { trigger: 'x' })]);
    expect(buildExperienceNudge([user(), saved, user()])).toBe('');
    const updated = workTurn(CAPTURE_MIN_TOOL_CALLS + 2, [viaExecute('update_command', { commandId: 'c' })]);
    expect(buildExperienceNudge([user(), updated, user()])).toBe('');
  });

  it('stays silent when the turn ended on an error (not a success to capture)', () => {
    const failed = assistant([
      ...Array.from({ length: CAPTURE_MIN_TOOL_CALLS }, () => toolPart('bash', { command: 'x' })),
      toolPart('bash', { command: 'y' }, { error: true }),
      text('That failed.'),
    ]);
    expect(buildExperienceNudge([user(), failed, user()])).toBe('');
  });

  it('stays silent when the turn ended with no text (an unfinished turn)', () => {
    const parts = Array.from({ length: CAPTURE_MIN_TOOL_CALLS + 1 }, () => toolPart('read_page'));
    expect(buildExperienceNudge([user(), assistant(parts), user()])).toBe('');
  });

  it('stays silent when the agent was following a user skill that worked (nothing new to capture)', () => {
    const turn = workTurn(CAPTURE_MIN_TOOL_CALLS + 2, [
      toolPart('load_skill', { name: 'weekly-report' }, { output: USER_SKILL_LOAD_OUTPUT }),
    ]);
    expect(buildExperienceNudge([user(), turn, user()])).toBe('');
  });

  it('only looks at the previous turn, not older ones', () => {
    expect(
      buildExperienceNudge([user(), workTurn(CAPTURE_MIN_TOOL_CALLS + 5), user(), workTurn(1), user()]),
    ).toBe('');
  });

  it('returns empty with no previous assistant turn', () => {
    expect(buildExperienceNudge([user()])).toBe('');
    expect(buildExperienceNudge([])).toBe('');
  });

  it('needs create_command to offer saving a skill', () => {
    const history = [user(), workTurn(CAPTURE_MIN_TOOL_CALLS), user()];
    expect(buildExperienceNudge(history, ['read_page', 'load_skill'])).toBe('');
    expect(buildExperienceNudge(history, ['read_page', 'create_command', 'create_page'])).toContain('EXPERIENCE CHECK');
  });
});

describe('buildExperienceNudge — refine', () => {
  function failedSkillTurn(errors: number, extra: Part[] = []): UIMessage {
    return assistant([
      toolPart('load_skill', { name: 'weekly-report' }, { output: USER_SKILL_LOAD_OUTPUT }),
      ...Array.from({ length: errors }, () => toolPart('http_request', {}, { error: true })),
      ...extra,
      text('I hit problems.'),
    ]);
  }

  it('nudges to refine a user skill that was followed and then hit errors', () => {
    const nudge = buildExperienceNudge([user(), failedSkillTurn(REFINE_MIN_ERRORS), user()]);
    expect(nudge).toContain('weekly-report');
    expect(nudge).toContain('skillpage1');
    expect(nudge).toContain(`${REFINE_MIN_ERRORS} tool errors`);
    expect(nudge).toMatch(/transient/i);
  });

  it('treats an execute_tool result carrying an error field as an error', () => {
    const turn = assistant([
      viaExecute('load_skill', { name: 'weekly-report' }, { output: USER_SKILL_LOAD_OUTPUT }),
      ...Array.from({ length: REFINE_MIN_ERRORS }, () =>
        viaExecute('http_request', {}, { output: { error: 'Invalid parameters for http_request' } })),
      text('hmm'),
    ]);
    expect(buildExperienceNudge([user(), turn, user()])).toContain('weekly-report');
  });

  it('ignores errors that happened before the skill was loaded', () => {
    const turn = assistant([
      ...Array.from({ length: REFINE_MIN_ERRORS + 1 }, () => toolPart('bash', {}, { error: true })),
      toolPart('load_skill', { name: 'weekly-report' }, { output: USER_SKILL_LOAD_OUTPUT }),
      text('ok'),
    ]);
    expect(buildExperienceNudge([user(), turn, user()])).not.toContain('weekly-report');
  });

  it('never nudges to edit a built-in skill', () => {
    const turn = assistant([
      toolPart('load_skill', { name: 'spreadsheets' }, { output: '<skill_instructions name="spreadsheets">x</skill_instructions>' }),
      ...Array.from({ length: REFINE_MIN_ERRORS + 2 }, () => toolPart('edit_sheet_cells', {}, { error: true })),
      text('hmm'),
    ]);
    expect(buildExperienceNudge([user(), turn, user()])).toBe('');
  });

  it('stays silent when the agent already edited the skill page', () => {
    const turn = failedSkillTurn(REFINE_MIN_ERRORS + 1, [toolPart('replace_lines', { pageId: 'skillpage1' })]);
    expect(buildExperienceNudge([user(), turn, user()])).toBe('');
  });

  it('stays silent below the error threshold', () => {
    expect(buildExperienceNudge([user(), failedSkillTurn(REFINE_MIN_ERRORS - 1), user()])).toBe('');
  });

  it('needs a page-editing tool to suggest refining', () => {
    const history = [user(), failedSkillTurn(REFINE_MIN_ERRORS), user()];
    expect(buildExperienceNudge(history, ['read_page', 'load_skill'])).toBe('');
    expect(buildExperienceNudge(history, ['replace_lines'])).toContain('weekly-report');
  });

  it('is deterministic', () => {
    const history = [user(), failedSkillTurn(REFINE_MIN_ERRORS), user()];
    expect(buildExperienceNudge(history)).toBe(buildExperienceNudge(history));
  });
});
