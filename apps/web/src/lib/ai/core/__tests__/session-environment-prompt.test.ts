/**
 * The per-turn SESSION ENVIRONMENT block: what a session started in an
 * environment is told about where it runs.
 */
import { describe, it, expect } from 'vitest';
import { buildSessionEnvironmentPrompt, type SessionEnvironmentPromptInput } from '../session-environment-prompt';

const LOCAL: SessionEnvironmentPromptInput = {
  conversationId: 'conv_kv725pqqj5go7rcvp2mv',
  name: 'Mac Studio',
  substrate: 'local',
  machineLabel: 'jono-macstudio',
  connection: 'connected',
  paused: false,
  allowedOps: ['fs_read', 'fs_write'],
};

describe('buildSessionEnvironmentPrompt', () => {
  it("given a LOCAL env, should say it is the person's own computer, name it, and give the address to use", () => {
    const prompt = buildSessionEnvironmentPrompt(LOCAL);
    expect(prompt).toMatch(/OWN COMPUTER/);
    expect(prompt).toContain('"Mac Studio"');
    expect(prompt).toContain('machine "jono-macstudio"');
    expect(prompt).toContain('environmentId "conv_kv725pqqj5go7rcvp2mv"');
    expect(prompt).toMatch(/not a cloud sandbox/i);
  });

  it('should list exactly the operations the server policy allows', () => {
    const prompt = buildSessionEnvironmentPrompt(LOCAL);
    expect(prompt).toContain('Allowed here: read files, write files.');
    expect(prompt).not.toContain('run commands');
    expect(buildSessionEnvironmentPrompt({ ...LOCAL, allowedOps: [] })).toMatch(/has not allowed any operation/);
  });

  it('given the machine is disconnected, should say so and how to reconnect', () => {
    expect(buildSessionEnvironmentPrompt({ ...LOCAL, connection: 'disconnected' })).toMatch(/disconnected right now.*pagespace env connect/);
    expect(buildSessionEnvironmentPrompt(LOCAL)).not.toMatch(/pagespace env connect/);
  });

  it('given the owner paused it, should say nothing will run (and not ask to reconnect)', () => {
    const prompt = buildSessionEnvironmentPrompt({ ...LOCAL, paused: true, connection: 'disconnected' });
    expect(prompt).toMatch(/PAUSED/);
    expect(prompt).not.toMatch(/pagespace env connect/);
  });

  it('given the machine label equals the env name, should not repeat it', () => {
    expect(buildSessionEnvironmentPrompt({ ...LOCAL, name: 'my-laptop', machineLabel: 'my-laptop' })).not.toContain('machine "my-laptop"');
  });

  it('given a CLOUD env, should name it as a persistent cloud sandbox with the same address', () => {
    const prompt = buildSessionEnvironmentPrompt({ ...LOCAL, name: 'dev', substrate: 'sprite', machineLabel: null, connection: null, allowedOps: null });
    expect(prompt).toContain('cloud environment "dev"');
    expect(prompt).toContain('environmentId "conv_kv725pqqj5go7rcvp2mv"');
    expect(prompt).not.toMatch(/OWN COMPUTER/);
  });

  it('is deterministic', () => {
    expect(buildSessionEnvironmentPrompt(LOCAL)).toBe(buildSessionEnvironmentPrompt({ ...LOCAL }));
  });
});
