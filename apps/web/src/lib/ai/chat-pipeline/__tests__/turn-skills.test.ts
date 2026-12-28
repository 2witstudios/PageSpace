import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { ModelMessage, UIMessage } from 'ai';
import type { PermittedSkill } from '@pagespace/lib/commands/skill-access';

const { info, planPermittedSkill, lostSkillsNotice, isRouterOn, routerBlockedReason } = vi.hoisted(() => ({ info: vi.fn(), planPermittedSkill: vi.fn(), lostSkillsNotice: vi.fn(), isRouterOn: vi.fn(), routerBlockedReason: vi.fn() }));
vi.mock('@pagespace/lib/logging/logger-config', () => {
  const logger = { info, warn: vi.fn(), error: vi.fn(), debug: vi.fn(), child: () => ({ info: vi.fn() }) };
  return { loggers: { ai: logger, api: logger } };
});
vi.mock('@/lib/ai/tools/skill-tools', () => ({ planPermittedSkill, lostSkillsNotice }));
vi.mock('@/lib/ai/skill-router/access', () => ({ isRouterOn, routerBlockedReason }));

import { appendTurnContextToLastUserMessage, buildVolatileTurnContext } from '@/lib/ai/core/prompt-assembly';
import { startTurnSkills, ROUTER_DEADLINE_MS, type TurnSkills, type TurnSkillsInput } from '../turn-skills';
import { CALIBRATED_CHECKPOINT, MAX_QUESTIONS } from '@/lib/ai/skill-router/decider';

const SECRET = 'MESSAGE-TEXT-THAT-MUST-NOT-BE-LOGGED';
const CATALOG = 'AVAILABLE COMMANDS:\n• plan';
const user = (text: string): UIMessage => ({ id: 'm1', role: 'user', parts: [{ type: 'text', text }] });
const permitted = (name: string, over: Partial<PermittedSkill> = {}): PermittedSkill => ({
  name, description: `Use when ${name}.`, scope: 'builtin', commandId: `builtin:${name}`, pinned: false, ...over,
});
const SKILLS = [permitted('spreadsheets'), permitted('plan', { scope: 'user', commandId: 'cmd1' }), permitted('pinned', { pinned: true })];
/** What prepareHistoryForModel found the model will receive. */
const received = (whole: string[] = [], lost: string[] = []): TurnSkillsInput['prepared'] =>
  Promise.resolve({ wholeSkills: new Set(whole), lostSkills: lost });
const input = (over: Partial<TurnSkillsInput> = {}): TurnSkillsInput => ({
  userId: 'u1', ownModelKey: false, contentDriveIds: ['d1'],
  surface: 'page', conversationId: 'conv1', history: [user(SECRET)], allowedToolNames: ['load_skill'],
  catalog: { catalogPrompt: CATALOG, permittedSkills: SKILLS }, commandPlans: [], pinnedSkillsPrompt: '', prepared: received(), ...over,
});

const FRAGMENTS = { timestampPrompt: 'TIME', locationPrompt: 'PLACE', environmentPrompt: '', mentionPrompt: 'MENTION', commandPrompt: 'CHIP' };
const MESSAGES = [{ role: 'user', content: 'hello' }] as ModelMessage[];
/** What master sends: the turn's fragments and the catalog, no router. */
const todays = (over: Partial<TurnSkillsInput> = {}) => {
  const { catalog, history, allowedToolNames } = input(over);
  return appendTurnContextToLastUserMessage(MESSAGES, buildVolatileTurnContext({
    ...FRAGMENTS, commandCatalogPrompt: catalog.catalogPrompt, experience: { history, availableTools: allowedToolNames },
  }));
};
const sent = async (skills: TurnSkills, toolContext: object = {}) => (await skills.contextAppender(toolContext, FRAGMENTS))(MESSAGES);
const text = (messages: ModelMessage[]) => String(messages[0].content);

const fetchMock = vi.fn();
/** Answers yes to every question. */
const yesToAll = async (_url: string, init: RequestInit) => {
  const { questions } = JSON.parse(init.body as string);
  return new Response(JSON.stringify({ model: CALIBRATED_CHECKPOINT, answers: Object.fromEntries(Object.keys(questions).map((q) => [q, { noul: 0.95 }])), usage: { input_tokens: 500, cost: 0.00002 } }));
};
const askedAbout = () => Object.values(JSON.parse(fetchMock.mock.calls[0][1].body).questions as Record<string, { instructions: string }>).map((q) => /playbook "([^"]+)"/.exec(q.instructions)![1]);
const logged = (line: string) => info.mock.calls.find(([message]) => message === `skill router: ${line}`)?.[1];

beforeEach(() => {
  vi.stubGlobal('fetch', fetchMock.mockReset().mockImplementation(yesToAll));
  vi.stubEnv('OPENROUTER_DEFAULT_API_KEY', 'key');
  info.mockReset();
  isRouterOn.mockReset().mockResolvedValue(true);
  routerBlockedReason.mockReset().mockResolvedValue(null);
  lostSkillsNotice.mockReset().mockImplementation(async (names: string[]) => (names.length ? `LOST ${names.join()}` : ''));
  planPermittedSkill.mockReset().mockImplementation(async ({ name }: PermittedSkill) => ({
    kind: 'inject',
    injection: { commandId: `builtin:${name}`, trigger: name, label: name, scope: 'builtin', description: 'd', entryPage: null, children: [], dynamicContent: `BODY of ${name}` },
  }));
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('switched off', () => {
  it('sends exactly today\'s message, calls nothing and logs nothing', async () => {
    isRouterOn.mockResolvedValue(false);
    const skills = startTurnSkills(input());
    expect(await sent(skills)).toEqual(todays());
    skills.finished('a1', [{ toolCalls: [{ toolName: 'load_skill', input: { name: 'plan' } }] }]);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(planPermittedSkill).not.toHaveBeenCalled();
    expect(info).not.toHaveBeenCalled();
    expect(isRouterOn).toHaveBeenCalledTimes(1);
    expect(routerBlockedReason).not.toHaveBeenCalled();
  });

  it('treats a flag not read in time as off: today\'s message, no log, and no call afterwards', async () => {
    vi.useFakeTimers();
    isRouterOn.mockImplementation(() => new Promise((resolve) => setTimeout(() => resolve(true), ROUTER_DEADLINE_MS + 100)));
    const skills = startTurnSkills(input());
    const message = sent(skills);
    await vi.advanceTimersByTimeAsync(ROUTER_DEADLINE_MS);
    expect(await message).toEqual(todays());
    await vi.advanceTimersByTimeAsync(1_000);
    skills.finished('a1', []);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(info).not.toHaveBeenCalled();
  });
});

describe('a named person\'s turn that is not routed is still exactly today\'s', () => {
  const many = Array.from({ length: MAX_QUESTIONS + 1 }, (_, i) => permitted(`s${i}`));
  const chip = [{ kind: 'inject', injection: { trigger: 'plan' } }] as unknown as TurnSkillsInput['commandPlans'];

  it.each<[string, Partial<TurnSkillsInput>, object]>([
    ['more skills than one call may ask about', { catalog: { catalogPrompt: CATALOG, permittedSkills: many } }, { status: 'too-many-skills', candidateCount: MAX_QUESTIONS + 1 }],
    ['an agent without load_skill', { allowedToolNames: ['read_page'] }, { status: 'nothing-to-ask' }],
    ['a new person\'s first conversation', { firstConversation: true }, { status: 'not-allowed', reason: 'first-conversation' }],
    ['no permitted skills', { catalog: { catalogPrompt: '', permittedSkills: [] } }, { status: 'nothing-to-ask' }],
    ['every skill already loaded or invoked by chip', { prepared: received(['spreadsheets']), commandPlans: chip }, { status: 'nothing-to-ask', candidateCount: 0 }],
  ])('%s: no call, and the reason is logged', async (_label, over, record) => {
    expect(await sent(startTurnSkills(input(over)))).toEqual(todays(over));
    expect(fetchMock).not.toHaveBeenCalled();
    expect(logged('decided')).toMatchObject(record);
  });

  it('a turn whose text may not go to the model: no call, and the reason is logged', async () => {
    routerBlockedReason.mockResolvedValue('org-model-policy');
    expect(await sent(startTurnSkills(input()))).toEqual(todays());
    expect(fetchMock).not.toHaveBeenCalled();
    expect(logged('decided')).toMatchObject({ status: 'not-allowed', reason: 'org-model-policy' });
  });

  it.each<[string, () => Promise<Response>, object]>([
    ['the request fails', async () => { throw new TypeError(`fetch failed for ${SECRET}`); }, { status: 'error', reason: 'TypeError' }],
    ['the credit runs out', async () => new Response(SECRET, { status: 402 }), { status: 'error', reason: 'http-402' }],
    ['the answer is not JSON', async () => new Response(SECRET), { status: 'error', reason: 'SyntaxError' }],
    ['no skill scores high enough', async () => new Response(JSON.stringify({ model: CALIBRATED_CHECKPOINT, answers: { q0: { noul: 0.84 } } })), { status: 'none' }],
    ['another checkpoint answers', async () => new Response(JSON.stringify({ model: 'typesafe/jev-9', answers: { q0: { noul: 1 } } })), { status: 'uncalibrated' }],
  ])('%s', async (_label, respond, record) => {
    fetchMock.mockImplementation(respond);
    expect(await sent(startTurnSkills(input()))).toEqual(todays());
    expect(logged('decided')).toMatchObject(record);
    expect(JSON.stringify(info.mock.calls)).not.toContain(SECRET);
  });

  it('the request is slow: gives up at the deadline and aborts it', async () => {
    vi.useFakeTimers();
    fetchMock.mockImplementation(() => new Promise(() => undefined));
    const message = sent(startTurnSkills(input()));
    await vi.advanceTimersByTimeAsync(ROUTER_DEADLINE_MS);
    expect(await message).toEqual(todays());
    expect(fetchMock.mock.calls[0][1].signal.aborted).toBe(true);
    expect(logged('decided')).toMatchObject({ status: 'timeout', reason: 'model' });
  });

  it('the access check is slow: gives up at the deadline and never makes the call afterwards', async () => {
    vi.useFakeTimers();
    routerBlockedReason.mockImplementation(() => new Promise((resolve) => setTimeout(() => resolve(null), ROUTER_DEADLINE_MS + 100)));
    const message = sent(startTurnSkills(input()));
    await vi.advanceTimersByTimeAsync(ROUTER_DEADLINE_MS);
    expect(await message).toEqual(todays());
    expect(logged('decided')).toMatchObject({ status: 'timeout', reason: 'access' });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('the access check fails: no call, and the kind of failure is logged', async () => {
    routerBlockedReason.mockRejectedValue(new TypeError(SECRET));
    expect(await sent(startTurnSkills(input()))).toEqual(todays());
    expect(fetchMock).not.toHaveBeenCalled();
    expect(logged('decided')).toMatchObject({ status: 'error', reason: 'TypeError' });
  });

  it.each([
    ['never arrives', () => new Promise(() => undefined)],
    ['fails to load', async () => { throw new Error(SECRET); }],
    ['is one the person can no longer read', async () => null],
  ])('the chosen playbook %s', async (_label, resolve) => {
    vi.useFakeTimers();
    planPermittedSkill.mockImplementation(resolve as never);
    const skills = startTurnSkills(input());
    const message = sent(skills);
    await vi.advanceTimersByTimeAsync(ROUTER_DEADLINE_MS);
    expect(await message).toEqual(todays());
    skills.finished('a1', []);
    expect(logged('turn finished')).toMatchObject({ status: 'selected', injected: [] });
  });
});

describe('switched on', () => {
  it('selects only from the permitted, unpinned skills, even when the model says yes to all', async () => {
    const toolContext = { userId: 'u1' };
    const message = text(await sent(startTurnSkills(input()), toolContext));
    expect(askedAbout()).toEqual(['spreadsheets', 'plan']);
    // The very skills that were scored, not whatever a name finds later.
    expect(planPermittedSkill.mock.calls).toEqual([[SKILLS[1], toolContext], [SKILLS[0], toolContext]]);
    expect(message).toContain('BODY of spreadsheets');
    expect(message).toContain('BODY of plan');
  });

  it('only adds: today\'s message with the playbooks after the command catalog', async () => {
    const routed = text(await sent(startTurnSkills(input())));
    const start = routed.indexOf('\n\nSKILLS FOR THIS MESSAGE');
    const end = routed.lastIndexOf('\n\nCHIP');
    expect(routed.slice(0, start).endsWith(CATALOG)).toBe(true);
    expect(routed.slice(0, start) + routed.slice(end)).toBe(text(todays()));
  });

  it('asks about exactly MAX_QUESTIONS skills, but not one more', async () => {
    const permittedSkills = Array.from({ length: MAX_QUESTIONS }, (_, i) => permitted(`s${i}`));
    await sent(startTurnSkills(input({ catalog: { catalogPrompt: '', permittedSkills } })));
    expect(askedAbout()).toHaveLength(MAX_QUESTIONS);
  });

  it('logs ids and numbers only: the choice, scores, latency, cost, and any load_skill afterwards', async () => {
    const skills = startTurnSkills(input());
    await sent(skills);
    skills.finished('assistant1', [
      { toolCalls: [{ toolName: 'load_skill', input: { name: 'plan' } }] },
      { toolCalls: [{ toolName: 'execute_tool', input: { tool_name: 'load_skill', parameters: { name: SECRET } } }, { toolName: 'read_page', input: {} }] },
      {},
    ]);
    expect(logged('decided')).toEqual({
      surface: 'page', conversationId: 'conv1', status: 'selected', reason: undefined, candidateCount: 2,
      selected: ['cmd1', 'builtin:spreadsheets'], scores: { 'builtin:spreadsheets': 0.95, cmd1: 0.95 },
      latencyMs: expect.any(Number), inputTokens: 500, costUsd: 0.00002,
    });
    expect(logged('turn finished')).toEqual({
      surface: 'page', conversationId: 'conv1', assistantMessageId: 'assistant1', status: 'selected',
      injected: ['cmd1', 'builtin:spreadsheets'], waitedMs: expect.any(Number), costUsd: 0.00002, loadSkillCalls: 2, loadedSkills: ['cmd1'],
    });
    expect(JSON.stringify(info.mock.calls)).not.toContain(SECRET);
  });
});

describe('skills the model no longer holds whole (#3548)', () => {
  const chipFor = (trigger: string) => [{ kind: 'inject', injection: { trigger } }] as unknown as TurnSkillsInput['commandPlans'];

  it('asks about a skill the conversation loaded but the model will not receive whole', async () => {
    await sent(startTurnSkills(input({ prepared: received(['plan'], ['spreadsheets']) })));
    expect(askedAbout()).toEqual(['spreadsheets']);
  });

  it('starts routing before the history is prepared, and reads what it holds once it is', async () => {
    let settle: (value: Awaited<TurnSkillsInput['prepared']>) => void = () => undefined;
    const message = sent(startTurnSkills(input({ prepared: new Promise((resolve) => { settle = resolve; }) })));
    await vi.waitFor(() => expect(routerBlockedReason).toHaveBeenCalled());
    expect(fetchMock).not.toHaveBeenCalled();
    settle({ wholeSkills: new Set(['spreadsheets']), lostSkills: [] });
    await message;
    expect(askedAbout()).toEqual(['plan']);
  });

  it('gives the notice with the router off, and changes nothing else in the message', async () => {
    isRouterOn.mockResolvedValue(false);
    const toolContext = { userId: 'u1' };
    const message = text(await sent(startTurnSkills(input({ prepared: received([], ['spreadsheets']) })), toolContext));
    expect(lostSkillsNotice).toHaveBeenCalledWith(['spreadsheets'], toolContext, ['load_skill']);
    expect(message.replace('\n\nLOST spreadsheets', '')).toBe(text(todays()));
  });

  it('does not ask for a skill whose instructions this very message or the system prompt carries', async () => {
    const pinnedSkillsPrompt = 'PINNED SKILLS:\n<skill_instructions name="pinned">\nrules\n</skill_instructions>\nAlso pinned but not preloaded: large.';
    // 'spreadsheets' is routed into this message, 'plan' came by chip.
    const message = text(await sent(startTurnSkills(input({
      prepared: received([], ['spreadsheets', 'plan', 'pinned', 'large']), commandPlans: chipFor('plan'), pinnedSkillsPrompt,
    }))));
    expect(message).toContain('BODY of spreadsheets');
    expect(message).toContain('LOST large');
  });

  it('a history that could not be prepared does not leave a rejection nobody handles', async () => {
    isRouterOn.mockResolvedValue(false);
    const prepared = Promise.reject(new Error('db down')) as TurnSkillsInput['prepared'];
    startTurnSkills(input({ prepared }));
    await expect(prepared).rejects.toThrow('db down');
  });
});
