import { describe, expect, it } from 'vitest';
import { BUILTIN_SKILLS } from '@pagespace/lib/commands/command-core';
import { buildFirstConversationPrompt } from '../first-conversation-prompt';
import { FIRST_CONVERSATION_SKILL_BODY } from '../../skills/bodies/first-conversation';
import { getSkillBody } from '../../skills/skill-bodies';
import { KNOWN_AGENT_TOOL_NAMES } from '../../skills/__tests__/agent-tool-registry';

const ALL = ['create_page', 'update_agent_config', 'bash', 'writeFile', 'create_tool'];
const build = (availableTools: string[]) => buildFirstConversationPrompt({ homeDriveId: 'home1', availableTools });

describe('buildFirstConversationPrompt', () => {
  it('should carry the procedure and the Home drive to create the agent in', () => {
    expect(build(ALL)).toContain(FIRST_CONVERSATION_SKILL_BODY.trim());
    expect(build(ALL)).toContain('Home driveId: home1');
  });

  it('given every tool that writes, runs and saves code, should say code can run', () => {
    expect(build(ALL)).toContain('Code can run this turn');
  });

  it.each(['bash', 'writeFile', 'create_tool'])('given no %s, should say no tool can be built', (missing) => {
    const prompt = build(ALL.filter((name) => name !== missing));
    expect(prompt).toContain('Code cannot run in this conversation right now');
    expect(prompt).not.toContain('Code can run this turn');
  });

  it('given a read-only turn, should say only that: it takes the code tools away as well', () => {
    const prompt = build(['read_page']);
    expect(prompt).toContain('cannot create or change pages');
    expect(prompt).not.toMatch(/Code can(not)? run/);
  });

  it.each(['create_page', 'update_agent_config'])('given no %s (read-only), should say pages cannot be made', (missing) => {
    expect(build(ALL.filter((name) => name !== missing))).toContain('cannot create or change pages');
    expect(build(ALL)).not.toContain('cannot create or change pages');
  });
});

describe('the first-conversation body', () => {
  it('should not be a registered skill: that would offer it in every conversation', () => {
    expect(getSkillBody('first-conversation')).toBeNull();
    expect(BUILTIN_SKILLS.map((skill) => skill.trigger)).not.toContain('first-conversation');
  });

  it('should name only tools that exist', () => {
    const mentioned = [...new Set([...FIRST_CONVERSATION_SKILL_BODY.matchAll(/`([a-z]+(?:_[a-z]+)+)`/g)].map((m) => m[1]))];
    expect(mentioned).toContain('create_tool');
    expect(mentioned.filter((name) => !KNOWN_AGENT_TOOL_NAMES.has(name))).toEqual([]);
  });

  it('should load only skills that exist', () => {
    const loaded = [...FIRST_CONVERSATION_SKILL_BODY.matchAll(/load_skill\("([^"]+)"\)/g)].map((m) => m[1]);
    expect(loaded.length).toBeGreaterThan(0);
    expect(loaded.filter((trigger) => getSkillBody(trigger) === null)).toEqual([]);
  });
});
