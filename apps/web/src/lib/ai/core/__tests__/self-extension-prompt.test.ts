import { describe, it, expect } from 'vitest';
import { buildSelfExtensionPrompt } from '../self-extension-prompt';
import { buildSystemPrompt } from '../system-prompt';

const FULL = [
  'create_page', 'replace_lines', 'read_page', 'tool_search', 'load_skill',
  'bash', 'list_environments', 'http_request', 'list_accounts',
  'create_workflow', 'create_command', 'update_command', 'spawn_session',
];

describe('buildSelfExtensionPrompt', () => {
  it('tells a fully-equipped agent to build what it lacks, with every route it holds', () => {
    const prompt = buildSelfExtensionPrompt(FULL);
    expect(prompt).toContain('BUILD WHAT YOU LACK');
    expect(prompt).toContain('load_skill("build-what-you-lack")');
    expect(prompt).toContain('sandbox');
    expect(prompt).toContain("user's own computer");
    expect(prompt).toContain('http_request');
    expect(prompt).toContain('create_workflow');
    expect(prompt).toContain('create_command');
    expect(prompt).toContain('spawn_session');
  });

  it('forbids recording a missing capability in memory', () => {
    expect(buildSelfExtensionPrompt(FULL)).toMatch(/never write .*can't.* into (your )?memory/i);
  });

  it('teaches capture-with-permission and refine-in-place when the agent can author skills', () => {
    const prompt = buildSelfExtensionPrompt(FULL);
    expect(prompt).toContain('LEARN FROM EXPERIENCE');
    expect(prompt).toMatch(/offer to save/i);
    expect(prompt).toMatch(/after they agree/i);
    expect(prompt).toMatch(/owner or admin/i);
    expect(prompt).toContain('load_skill("skill-authoring")');
  });

  it('names only the routes the agent actually holds', () => {
    const prompt = buildSelfExtensionPrompt(['create_page', 'replace_lines', 'http_request', 'load_skill']);
    expect(prompt).toContain('http_request');
    expect(prompt).not.toContain('bash');
    expect(prompt).not.toContain('sandbox');
    expect(prompt).not.toContain('create_workflow');
    expect(prompt).not.toContain('spawn_session');
    expect(prompt).not.toContain('LEARN FROM EXPERIENCE');
  });

  it('mentions the computer bridge only with list_environments', () => {
    expect(buildSelfExtensionPrompt(['bash', 'load_skill'])).not.toContain("user's own computer");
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
    expect(prompt).toContain('LEARN FROM EXPERIENCE');
  });

  it('stays compact: it is in every system prompt', () => {
    expect(buildSelfExtensionPrompt(undefined).length).toBeLessThan(2_000);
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
