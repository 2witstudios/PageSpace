/**
 * GA wave 2 — is the conversation's bound session on a LOCAL environment?
 * Only then is `request_env_approval` offered. Every failure is "not local".
 */
import { describe, it, expect } from 'vitest';
import {
  resolveLocalEnvBinding,
  resolveSessionEnvironmentPrompt,
  withEnvApprovalTool,
  type LocalEnvBindingDeps,
  type SessionEnvironmentPromptDeps,
} from '../local-env-binding';
import type { DriveEnvDTO } from '@pagespace/lib/drive-envs/env-contract';

function deps(over: Partial<LocalEnvBindingDeps> = {}): LocalEnvBindingDeps {
  return {
    findSessionForConversation: async () => ({ envId: 'env_1' }),
    findEnv: async () => ({ substrate: 'local' }),
    ...over,
  };
}

describe('resolveLocalEnvBinding', () => {
  it('given a bound session on a local env, should answer the envId', async () => {
    expect(await resolveLocalEnvBinding('conv_1', deps())).toEqual({ envId: 'env_1' });
  });

  it.each([
    ['no conversation id', undefined, deps()],
    ['no session', 'conv_1', deps({ findSessionForConversation: async () => null })],
    ['a session with no env (ephemeral)', 'conv_1', deps({ findSessionForConversation: async () => ({ envId: null }) })],
    ['a Sprite env', 'conv_1', deps({ findEnv: async () => ({ substrate: 'sprite' }) })],
    ['a missing env row', 'conv_1', deps({ findEnv: async () => null })],
    ['a lookup that throws', 'conv_1', deps({ findSessionForConversation: async () => { throw new Error('db down'); } })],
  ])('given %s, should answer null (the tool is not offered)', async (_label, conversationId, d) => {
    expect(await resolveLocalEnvBinding(conversationId, d)).toBeNull();
  });
});

describe('withEnvApprovalTool', () => {
  it('given no conversation id (the production lookup answers null), should return the tools untouched and pause only on ask_user', async () => {
    const tools = { finish: {} };
    expect(await withEnvApprovalTool(tools, undefined)).toEqual({ tools, pauseToolNames: ['ask_user'], injected: false, environmentPrompt: '' });
  });
});

const LOCAL_DTO: DriveEnvDTO = {
  id: 'env_1',
  driveId: 'drive_1',
  name: 'Mac Studio',
  visibleToGlobalAssistant: false,
  isHome: false,
  createdAt: '2026-11-01T00:00:00.000Z',
  substrate: 'local',
  status: 'connected',
  label: 'jono-macstudio',
  enrolled: true,
  serverPolicy: { ops: ['fs_read', 'exec'], checkpoint: false },
  ownerId: 'user_1',
  capabilities: null,
  paused: false,
  accessLevel: 'ask_me',
  effectiveAccessLevel: null,
  agentExceptions: [],
};

function promptDeps(over: Partial<SessionEnvironmentPromptDeps> = {}): SessionEnvironmentPromptDeps {
  return {
    findSessionForConversation: async () => ({ envId: 'env_1' }),
    readEnv: async () => LOCAL_DTO,
    ...over,
  };
}

describe('resolveSessionEnvironmentPrompt', () => {
  it("given a session bound to a LOCAL env, should tell the agent it runs on the person's computer, with that env's policy", async () => {
    const prompt = await resolveSessionEnvironmentPrompt('conv_1', promptDeps());
    expect(prompt).toMatch(/OWN COMPUTER/);
    expect(prompt).toContain('"Mac Studio"');
    expect(prompt).toContain('environmentId "conv_1"');
    expect(prompt).toContain('read files, run commands');
  });

  it('given a session bound to a CLOUD env, should name the cloud environment', async () => {
    const cloud: DriveEnvDTO = { id: 'env_2', driveId: 'drive_1', name: 'dev', visibleToGlobalAssistant: false, isHome: true, createdAt: LOCAL_DTO.createdAt, substrate: 'sprite', status: 'running' };
    expect(await resolveSessionEnvironmentPrompt('conv_1', promptDeps({ readEnv: async () => cloud }))).toContain('cloud environment "dev"');
  });

  it.each([
    ['no conversation id', undefined, promptDeps()],
    ['no session', 'conv_1', promptDeps({ findSessionForConversation: async () => null })],
    ['an ephemeral session', 'conv_1', promptDeps({ findSessionForConversation: async () => ({ envId: null }) })],
    ['a missing env row', 'conv_1', promptDeps({ readEnv: async () => null })],
    ['a lookup that throws', 'conv_1', promptDeps({ readEnv: async () => { throw new Error('db down'); } })],
  ])('given %s, should add no block', async (_label, conversationId, d) => {
    expect(await resolveSessionEnvironmentPrompt(conversationId, d)).toBe('');
  });
});
