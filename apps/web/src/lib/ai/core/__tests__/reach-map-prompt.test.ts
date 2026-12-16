/**
 * The turn-one map of an agent's reach: a STABLE half (what kinds of things
 * this agent can touch, derived only from the tools it holds) and a VOLATILE
 * half (the person's own computers and their live state, for the assistant).
 */
import { describe, it, expect } from 'vitest';
import {
  buildReachMapPrompt,
  buildComputersPrompt,
  type ComputerFact,
} from '../reach-map-prompt';

const WORKSPACE = ['list_drives', 'list_pages', 'read_page', 'create_page', 'search_pages'];
const SANDBOX = ['list_environments', 'bash', 'readFile', 'writeFile', 'editFile'];
const GIT = ['git_clone', 'gh_pr_create'];
const SESSIONS = ['spawn_session', 'list_sessions'];
const SCHEDULING = ['schedule_wakeup', 'watch', 'create_workflow', 'set_task_trigger'];
const EXTEND = ['create_command', 'load_skill', 'tool_search'];
const EVERYTHING = [
  ...WORKSPACE, ...SANDBOX, ...GIT, ...SESSIONS, ...SCHEDULING, ...EXTEND,
  'web_search', 'web_fetch', 'browser_navigate', 'http_request', 'list_accounts', 'int__github__list_repos',
];

const base = { surface: 'page' as const, localEnvsEnabled: true };

describe('buildReachMapPrompt', () => {
  it('should open with a YOUR REACH header and close with the build-it-if-missing rule', () => {
    const prompt = buildReachMapPrompt({ ...base, allowedToolNames: EVERYTHING });
    expect(prompt.startsWith('\n\nYOUR REACH')).toBe(true);
    expect(prompt).toMatch(/Before saying you can't/);
    expect(prompt).toMatch(/build it/i);
  });

  it('should name each capability family the agent holds, with the tool to reach it', () => {
    const prompt = buildReachMapPrompt({ ...base, allowedToolNames: EVERYTHING });
    expect(prompt).toMatch(/Workspace:/);
    expect(prompt).toMatch(/Web:.*web_search/);
    expect(prompt).toMatch(/Cloud sandbox:.*bash/);
    expect(prompt).toMatch(/GitHub:.*git_\*\/gh_\*/);
    expect(prompt).toMatch(/Browser:.*browser_\*/);
    expect(prompt).toMatch(/Accounts & APIs:.*http_request/);
    expect(prompt).toMatch(/Integrations:.*int__\*/);
    expect(prompt).toMatch(/Agents & sessions:.*spawn_session/);
    expect(prompt).toMatch(/Scheduling:.*schedule_wakeup/);
    expect(prompt).toMatch(/Save what you build:.*create_command/);
    expect(prompt).toMatch(/Go deeper:.*load_skill.*tool_search/);
  });

  it('should never mention a capability family the agent does not hold', () => {
    const prompt = buildReachMapPrompt({ ...base, allowedToolNames: WORKSPACE });
    expect(prompt).toMatch(/Workspace:/);
    for (const absent of ['Cloud sandbox', 'GitHub', 'Browser', 'Accounts & APIs', 'Integrations', 'Agents & sessions', 'Scheduling', 'Save what you build', 'bash', 'http_request', 'tool_search', 'computer']) {
      expect(prompt).not.toContain(absent);
    }
  });

  it('given file tools but no way to execute, should describe file access without claiming it can run code', () => {
    for (const tools of [['readFile'], ['readFile', 'writeFile', 'spawn_shell']]) {
      const prompt = buildReachMapPrompt({ ...base, allowedToolNames: [...WORKSPACE, ...tools] });
      expect(prompt).toMatch(/Cloud sandbox:/);
      expect(prompt).not.toMatch(/run code/);
    }
    for (const tools of [['bash'], ['spawn_shell', 'send_shell']]) {
      expect(buildReachMapPrompt({ ...base, allowedToolNames: [...WORKSPACE, ...tools] })).toMatch(/run code/);
    }
  });

  it('given only list_accounts, should describe listing accounts, not calling services', () => {
    const prompt = buildReachMapPrompt({ ...base, allowedToolNames: [...WORKSPACE, 'list_accounts'] });
    expect(prompt).toMatch(/Accounts & APIs:.*list_accounts/);
    expect(prompt).not.toMatch(/to call services/);
    expect(buildReachMapPrompt({ ...base, allowedToolNames: [...WORKSPACE, 'list_accounts', 'http_request'] })).toMatch(/to call services/);
  });

  it('given only agent-listing tools, should describe finding agents, not delegating', () => {
    const prompt = buildReachMapPrompt({ ...base, allowedToolNames: [...WORKSPACE, 'list_agents'] });
    expect(prompt).toMatch(/Agents & sessions:.*list_agents/);
    expect(prompt).not.toMatch(/delegate/);
    expect(buildReachMapPrompt({ ...base, allowedToolNames: [...WORKSPACE, 'list_agents', 'spawn_session'] })).toMatch(/delegate/);
  });

  it('given no tools at all, should return an empty string rather than an empty map', () => {
    expect(buildReachMapPrompt({ ...base, allowedToolNames: [] })).toBe('');
  });

  it('should be byte-identical for the same input (stable prefix, cache-safe)', () => {
    const input = { ...base, allowedToolNames: EVERYTHING };
    expect(buildReachMapPrompt(input)).toBe(buildReachMapPrompt({ ...input, allowedToolNames: [...EVERYTHING] }));
  });

  it('should not depend on the order of the tool list', () => {
    const forward = buildReachMapPrompt({ ...base, allowedToolNames: EVERYTHING });
    const reversed = buildReachMapPrompt({ ...base, allowedToolNames: [...EVERYTHING].reverse() });
    expect(reversed).toBe(forward);
  });

  it('should stay compact', () => {
    expect(buildReachMapPrompt({ ...base, surface: 'global', allowedToolNames: EVERYTHING }).length).toBeLessThan(2_400);
  });

  describe("the person's own computers", () => {
    it('given the assistant surface with sandbox tools, should point at YOUR COMPUTERS and say how to address one', () => {
      const prompt = buildReachMapPrompt({ ...base, surface: 'global', allowedToolNames: [...WORKSPACE, ...SANDBOX] });
      expect(prompt).toMatch(/Their computers:/);
      expect(prompt).toContain('YOUR COMPUTERS');
      expect(prompt).toMatch(/environmentId/);
    });

    it('given a page agent with sandbox tools, should say it cannot reach their computers and what to tell them instead', () => {
      const prompt = buildReachMapPrompt({ ...base, surface: 'page', allowedToolNames: [...WORKSPACE, ...SANDBOX] });
      expect(prompt).toMatch(/Their computers:/);
      expect(prompt).toMatch(/cannot reach/);
      expect(prompt).toMatch(/SESSION ENVIRONMENT/);
      expect(prompt).toMatch(/assistant/);
      expect(prompt).not.toContain('YOUR COMPUTERS');
    });

    it('given local environments are switched off for this deployment, should not mention computers at all', () => {
      for (const surface of ['global', 'page'] as const) {
        const prompt = buildReachMapPrompt({ surface, localEnvsEnabled: false, allowedToolNames: [...WORKSPACE, ...SANDBOX] });
        expect(prompt).not.toMatch(/computer/i);
      }
    });

    it('given no addressed sandbox tool (code execution off for this agent), should not mention computers', () => {
      const prompt = buildReachMapPrompt({ ...base, surface: 'global', allowedToolNames: [...WORKSPACE, ...SESSIONS] });
      expect(prompt).not.toMatch(/computer/i);
    });
  });
});

const MAC: ComputerFact = {
  id: 'cm0envmacstudio0000000001',
  label: 'Mac Studio',
  enrolled: true,
  connection: 'connected',
  paused: false,
  allowedOps: ['fs_read', 'fs_write', 'exec'],
  reachable: true,
};

describe('buildComputersPrompt', () => {
  it('given a connected, reachable computer, should name it, its allowed operations and its environmentId', () => {
    const prompt = buildComputersPrompt({ computers: [MAC], boundEnvId: null });
    expect(prompt.startsWith('YOUR COMPUTERS')).toBe(true);
    expect(prompt).toContain('"Mac Studio"');
    expect(prompt).toContain('connected');
    expect(prompt).toContain('read files, write files, run commands');
    expect(prompt).toContain('environmentId "cm0envmacstudio0000000001"');
    expect(prompt).toMatch(/runs on their real machine/);
  });

  it('given a disconnected computer, should say exactly what the person must run', () => {
    const prompt = buildComputersPrompt({ computers: [{ ...MAC, connection: 'disconnected' }], boundEnvId: null });
    expect(prompt).toMatch(/not connected/);
    expect(prompt).toContain('pagespace env connect');
    expect(prompt).toMatch(/PageSpace Desktop/);
    expect(prompt).toMatch(/copy/i);
    expect(prompt).not.toContain('`pagespace env connect`');
  });

  it('given a paused computer, should say nothing runs until the owner resumes it', () => {
    const prompt = buildComputersPrompt({ computers: [{ ...MAC, paused: true, connection: 'disconnected' }], boundEnvId: null });
    expect(prompt).toMatch(/stopped/i);
    expect(prompt).toMatch(/Resume/);
    expect(prompt).not.toContain('pagespace env connect');
  });

  it('given a computer this assistant may not use, should never give its id and should say which switch allows it', () => {
    const prompt = buildComputersPrompt({ computers: [{ ...MAC, reachable: false }], boundEnvId: null });
    expect(prompt).not.toContain(MAC.id);
    expect(prompt).toMatch(/not available to you/);
    expect(prompt).toContain('Let your assistants use this machine');
  });

  it('given a computer still awaiting enrollment, should never give its id and should say how to finish', () => {
    const prompt = buildComputersPrompt({ computers: [{ ...MAC, enrolled: false, connection: 'disconnected' }], boundEnvId: null });
    expect(prompt).not.toContain(MAC.id);
    expect(prompt).toMatch(/awaiting enrollment/);
    expect(prompt).toContain('pagespace env enroll');
    expect(prompt).not.toContain('`pagespace env enroll`');
    expect(prompt).toMatch(/copy/i);
  });

  it('given a computer with nothing allowed, should say so', () => {
    expect(buildComputersPrompt({ computers: [{ ...MAC, allowedOps: [] }], boundEnvId: null })).toMatch(/nothing is allowed yet/);
  });

  it('should leave out the computer this session already runs on (SESSION ENVIRONMENT covers it)', () => {
    const other = { ...MAC, id: 'cm0envlaptop00000000000002', label: 'Laptop' };
    const prompt = buildComputersPrompt({ computers: [MAC, other], boundEnvId: MAC.id });
    expect(prompt).not.toContain('"Mac Studio"');
    expect(prompt).toContain('"Laptop"');
  });

  it('given no computers at all, should say what to tell the person who asks for something on their computer', () => {
    const prompt = buildComputersPrompt({ computers: [], boundEnvId: null });
    expect(prompt).toMatch(/^YOUR COMPUTERS: none/);
    expect(prompt).toContain('Connect this computer');
    expect(prompt).toContain('pagespace env enroll');
    expect(prompt).toContain('pagespace env connect');
    expect(prompt).not.toMatch(/`pagespace env (enroll|connect)`/);
    expect(prompt).toMatch(/copy/i);
    expect(prompt).toMatch(/cloud sandbox/);
  });

  it('given only the computer this session runs on, should add nothing (SESSION ENVIRONMENT already says where it runs)', () => {
    expect(buildComputersPrompt({ computers: [MAC], boundEnvId: MAC.id })).toBe('');
  });

  it('given none usable right now, should still tell the agent what to say', () => {
    const prompt = buildComputersPrompt({ computers: [{ ...MAC, connection: 'disconnected' }], boundEnvId: null });
    expect(prompt).toMatch(/None is usable right now/);
  });

  it('should cap the list and say how many were left out', () => {
    const many = Array.from({ length: 12 }, (_, i) => ({ ...MAC, id: `cm0env${String(i).padStart(19, '0')}`, label: `Box ${i}` }));
    const prompt = buildComputersPrompt({ computers: many, boundEnvId: null });
    expect(prompt).toContain('"Box 7"');
    expect(prompt).not.toContain('"Box 8"');
    expect(prompt).toMatch(/4 more/);
    expect(prompt).toContain('list_environments');
  });

  it('should list usable computers first, in a stable order', () => {
    const off = { ...MAC, id: 'cm0envaaaa0000000000000003', label: 'A-off', connection: 'disconnected' as const };
    const prompt = buildComputersPrompt({ computers: [off, MAC], boundEnvId: null });
    expect(prompt.indexOf('"Mac Studio"')).toBeLessThan(prompt.indexOf('"A-off"'));
    expect(buildComputersPrompt({ computers: [MAC, off], boundEnvId: null })).toBe(prompt);
  });
});
