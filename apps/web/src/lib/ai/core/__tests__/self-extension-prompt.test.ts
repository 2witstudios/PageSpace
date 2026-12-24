import { describe, it, expect } from 'vitest';
import { buildSelfExtensionPrompt } from '../self-extension-prompt';
import { buildSystemPrompt } from '../system-prompt';

const FULL = [
  'create_page', 'replace_lines', 'read_page', 'tool_search', 'load_skill',
  'bash', 'list_environments', 'http_request', 'list_accounts',
  'create_workflow', 'create_command', 'update_command', 'spawn_session', 'create_tool',
];

describe('buildSelfExtensionPrompt', () => {
  it('given an agent not allowed the self-extension skills, should not point at them', () => {
    const prompt = buildSelfExtensionPrompt(FULL, { enabledSkills: [], pinnedSkills: [] });

    expect(prompt).toContain('BUILD WHAT YOU LACK');
    expect(prompt).not.toContain('load_skill(');
  });

  it('tells a fully-equipped agent to build what it lacks, with every route it holds', () => {
    const prompt = buildSelfExtensionPrompt(FULL);
    expect(prompt).toContain('BUILD WHAT YOU LACK');
    expect(prompt).toContain('load_skill("code-your-own-tools")');
    expect(prompt).toContain('sandbox');
    expect(prompt).toContain("user's computer");
    expect(prompt).toContain('http_request');
    expect(prompt).toContain('create_workflow');
    expect(prompt).toContain('create_command');
    expect(prompt).toContain('spawn_session');
    expect(prompt).toContain('create_tool makes it a callable tool');
  });

  it('forbids recording a missing capability in memory', () => {
    expect(buildSelfExtensionPrompt(FULL)).toMatch(/never note .*can't.* in memory/i);
  });

  it('teaches capture-with-permission and refine-in-place when the agent can author skills', () => {
    const prompt = buildSelfExtensionPrompt(FULL);
    expect(prompt).toMatch(/offer to save .* as a skill/i);
    expect(prompt).toMatch(/fix a skill that misled you/i);
    expect(prompt).toContain('load_skill("skill-authoring")');
  });

  it('names only the routes the agent actually holds', () => {
    const prompt = buildSelfExtensionPrompt(['create_page', 'replace_lines', 'http_request', 'load_skill']);
    expect(prompt).toContain('http_request');
    expect(prompt).not.toContain('bash');
    expect(prompt).not.toContain('sandbox');
    expect(prompt).not.toContain('create_workflow');
    expect(prompt).not.toContain('spawn_session');
    expect(prompt).not.toMatch(/as a skill/);
  });

  it('mentions callable tools only to an agent that can run a script and save one', () => {
    expect(buildSelfExtensionPrompt(['bash', 'load_skill'])).not.toContain('create_tool');
    expect(buildSelfExtensionPrompt(['http_request', 'create_tool'])).not.toContain('create_tool');
    expect(buildSelfExtensionPrompt(['bash', 'create_tool'])).toContain('create_tool');
  });

  it('mentions the computer bridge only with list_environments', () => {
    expect(buildSelfExtensionPrompt(['bash', 'load_skill'])).not.toContain("user's computer");
  });

  it('points at load_skill only when the agent has it', () => {
    expect(buildSelfExtensionPrompt(['bash', 'create_page'])).not.toContain('load_skill');
  });

  it('is empty for an agent that can neither build nor save anything (e.g. read-only)', () => {
    expect(buildSelfExtensionPrompt(['read_page', 'list_pages', 'tool_search'])).toBe('');
  });

  it('includes every route with no filtering context', () => {
    const prompt = buildSelfExtensionPrompt(undefined);
    expect(prompt).toContain('BUILD WHAT YOU LACK');
    expect(prompt).toMatch(/as a skill/);
  });

  it('stays compact: it is in every system prompt, voice included', () => {
    expect(buildSelfExtensionPrompt(undefined).length).toBeLessThan(480);
  });
});

describe('buildSystemPrompt includes the self-extension section', () => {
  it('for an agent that can build', () => {
    expect(buildSystemPrompt(false, undefined, false, FULL)).toContain('BUILD WHAT YOU LACK');
  });

  it('not for a read-only agent', () => {
    expect(buildSystemPrompt(true, undefined, false, ['read_page', 'list_pages'])).not.toContain('BUILD WHAT YOU LACK');
  });
});
