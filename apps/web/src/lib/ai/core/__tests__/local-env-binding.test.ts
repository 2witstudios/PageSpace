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
  resolveComputersPrompt,
  type ComputersPromptDeps,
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

describe('resolveComputersPrompt', () => {
  const machine = (over: Partial<Extract<DriveEnvDTO, { substrate: 'local' }>> = {}, revoked = false) => ({
    env: { ...LOCAL_DTO, ...over } as DriveEnvDTO,
    revoked,
  });
  const computersDeps = (machines: Array<{ env: DriveEnvDTO; revoked: boolean }>): ComputersPromptDeps => ({
    listOwnerMachines: async () => machines,
  });

  it('given a reachable connected machine, should list it with its id and allowed operations', async () => {
    const prompt = await resolveComputersPrompt({ ownerId: 'user_1', reachableEnvIds: new Set(['env_1']), boundEnvId: null }, computersDeps([machine()]));
    expect(prompt).toContain('"jono-macstudio"');
    expect(prompt).toContain('environmentId "env_1"');
    expect(prompt).toContain('read files, run commands');
  });

  it('given a machine the reach decision left out, should say it is not available and withhold its id', async () => {
    const prompt = await resolveComputersPrompt({ ownerId: 'user_1', reachableEnvIds: new Set(), boundEnvId: null }, computersDeps([machine()]));
    expect(prompt).toMatch(/not available to you/);
    expect(prompt).not.toContain('env_1');
  });

  it('given a revoked machine, should leave it out entirely', async () => {
    const prompt = await resolveComputersPrompt(
      { ownerId: 'user_1', reachableEnvIds: new Set(), boundEnvId: null },
      computersDeps([machine({}, true)]),
    );
    expect(prompt).toMatch(/^YOUR COMPUTERS: none/);
  });

  it('given no machines, should say what to tell the person', async () => {
    expect(await resolveComputersPrompt({ ownerId: 'user_1', reachableEnvIds: new Set(), boundEnvId: null }, computersDeps([]))).toMatch(/^YOUR COMPUTERS: none/);
  });

  it('given a lookup that throws, should add nothing rather than guess', async () => {
    const prompt = await resolveComputersPrompt(
      { ownerId: 'user_1', reachableEnvIds: new Set(), boundEnvId: null },
      { listOwnerMachines: async () => { throw new Error('db down'); } },
    );
    expect(prompt).toBe('');
  });
});
