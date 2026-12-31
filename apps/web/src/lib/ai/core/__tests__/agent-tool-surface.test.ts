/**
 * The stored-config → runtime-surface answer (issue #2460).
 *
 * The reported symptom was "enabledTools is ignored". It is not: the allowlist
 * is applied faithfully and the sandbox family is stripped DOWNSTREAM of it by
 * a switch the reporter could not see and had no tool-level way to set. These
 * tests pin the distinction, because getting it wrong sends whoever reads the
 * warning after the wrong fix.
 */
import { describe, it, expect } from 'vitest';
import {
  describeAgentToolSurface,
  blockedByGate,
  formatAgentToolSurfaceNotes,
  formatConfigSurfaceNotes,
  toolSurfaceEcho,
  RUNTIME_TOGGLE_TOOL_NAMES,
} from '../agent-tool-surface';
import { ALWAYS_UPFRONT_TOOLS } from '../../tools/tool-exposure';

const REGISTERED = [
  'read_page',
  'create_page',
  'trash_page',
  'regex_search',
  'bash',
  'readFile',
  'spawn_shell',
  'spawn_session',
  'git_clone',
];

describe('describeAgentToolSurface', () => {
  it('given sandbox tools configured while sandboxEnabled is off, should block them and name THAT gate', () => {
    const surface = describeAgentToolSurface({
      enabledTools: ['read_page', 'bash', 'readFile', 'spawn_shell', 'git_clone'],
      sandboxEnabled: false,
      toolExposureMode: 'upfront',
      registeredToolNames: REGISTERED,
    });

    expect(surface.granted).toEqual(['read_page']);
    expect(blockedByGate(surface, 'sandbox_disabled')).toEqual([
      'bash',
      'readFile',
      'spawn_shell',
      'git_clone',
    ]);
  });

  it('given the same config with sandboxEnabled on, should grant every one of them', () => {
    const surface = describeAgentToolSurface({
      enabledTools: ['read_page', 'bash', 'readFile', 'spawn_shell', 'git_clone'],
      sandboxEnabled: true,
      toolExposureMode: 'upfront',
      registeredToolNames: REGISTERED,
    });

    expect(surface.blocked).toEqual([]);
    expect(surface.granted).toEqual(['read_page', 'bash', 'readFile', 'spawn_shell', 'git_clone']);
  });

  it('given a name no registry offers, should block it as not_registered — enabling the sandbox would not bring it back', () => {
    const surface = describeAgentToolSurface({
      // `read_file` is what the reporter's worker actually tried to call, and
      // it is not the tool's name.
      enabledTools: ['read_file', 'bash'],
      sandboxEnabled: false,
      toolExposureMode: 'upfront',
      registeredToolNames: REGISTERED,
    });

    expect(blockedByGate(surface, 'not_registered')).toEqual(['read_file']);
    expect(blockedByGate(surface, 'sandbox_disabled')).toEqual(['bash']);
  });

  it('given a deployment whose registry omits the sandbox family (CODE_EXECUTION_ENABLED off), should blame the DEPLOYMENT, not the switch', () => {
    // `buildPageSpaceTools` registers the compute families only behind the
    // global kill switch, so on such a deployment `sandboxEnabled: true` would
    // change nothing. Saying "turn the switch on" there sends the reader after
    // a fix that cannot work — and a spawn must WARN rather than refuse,
    // because no config the caller can write will help.
    const noSandboxRegistry = REGISTERED.filter(
      (name) => !['bash', 'readFile', 'spawn_shell', 'git_clone'].includes(name),
    );
    const surface = describeAgentToolSurface({
      enabledTools: ['read_page', 'bash'],
      sandboxEnabled: true,
      toolExposureMode: 'upfront',
      registeredToolNames: noSandboxRegistry,
    });

    expect(blockedByGate(surface, 'not_registered')).toEqual(['bash']);
    expect(blockedByGate(surface, 'sandbox_disabled')).toEqual([]);
    expect(formatAgentToolSurfaceNotes(surface).join(' ')).toContain('does not offer them');
  });

  describe('given a saved tool (tool__<name>) in the list', () => {
    const surfaceOf = (enabledTools: string[], sandboxEnabled: boolean) =>
      describeAgentToolSurface({ enabledTools, sandboxEnabled, toolExposureMode: 'upfront', registeredToolNames: [...REGISTERED, 'writeFile'] });

    it('should grant it when the sandbox is on and bash and writeFile are granted too', () => {
      const surface = surfaceOf(['tool__quote', 'bash', 'writeFile'], true);
      expect(surface.granted).toEqual(['tool__quote', 'bash', 'writeFile']);
      expect(surface.blocked).toEqual([]);
    });

    it('should name the missing runners rather than call it unregistered', () => {
      const surface = surfaceOf(['tool__quote', 'bash'], true);
      expect(blockedByGate(surface, 'missing_runner')).toEqual(['tool__quote']);
      expect(formatAgentToolSurfaceNotes(surface).join(' ')).toContain('"writeFile"');
    });

    it('should name the sandbox switch when that is off', () => {
      expect(blockedByGate(surfaceOf(['tool__quote', 'bash', 'writeFile'], false), 'sandbox_disabled')).toEqual(['tool__quote', 'bash', 'writeFile']);
    });
  });

  it('given search exposure, should mark non-core granted tools deferred rather than lost', () => {
    const surface = describeAgentToolSurface({
      enabledTools: ['read_page', 'trash_page', 'bash'],
      sandboxEnabled: true,
      toolExposureMode: 'search',
      registeredToolNames: REGISTERED,
    });

    // read_page is core (sent upfront); the rest are reachable through
    // tool_search/execute_tool — present, not missing.
    expect(surface.granted).toEqual(['read_page', 'trash_page', 'bash']);
    expect(surface.deferred).toEqual(['trash_page', 'bash']);
    expect(surface.blocked).toEqual([]);
  });

  it('given an unconfigured agent, should block nothing — an empty allowlist asked for nothing', () => {
    const surface = describeAgentToolSurface({
      enabledTools: null,
      sandboxEnabled: false,
      toolExposureMode: 'upfront',
      registeredToolNames: REGISTERED,
    });

    expect(surface.blocked).toEqual([]);
    expect(surface.granted).toEqual(['read_page', 'create_page', 'trash_page', 'regex_search']);
  });
});

describe('formatAgentToolSurfaceNotes', () => {
  it('given a config the gates honour verbatim, should say nothing', () => {
    const surface = describeAgentToolSurface({
      enabledTools: ['read_page', 'create_page'],
      sandboxEnabled: false,
      toolExposureMode: 'upfront',
      registeredToolNames: REGISTERED,
    });

    expect(formatAgentToolSurfaceNotes(surface)).toEqual([]);
  });

  it('given sandbox tools blocked by the switch, should name the tools AND the fix', () => {
    const surface = describeAgentToolSurface({
      enabledTools: ['bash', 'spawn_shell'],
      sandboxEnabled: false,
      toolExposureMode: 'upfront',
      registeredToolNames: REGISTERED,
    });

    const notes = formatAgentToolSurfaceNotes(surface);
    expect(notes).toHaveLength(1);
    expect(notes[0]).toContain('bash, spawn_shell');
    expect(notes[0]).toContain('sandboxEnabled');
    expect(notes[0]).toContain('update_agent_config');
  });

  it('given a config that grants compute cleanly, should stay silent — the tier caveat is not a divergence', () => {
    const surface = describeAgentToolSurface({
      enabledTools: ['bash'],
      sandboxEnabled: true,
      toolExposureMode: 'upfront',
      registeredToolNames: REGISTERED,
    });

    // It is a real caveat, but it belongs to the config audience, not to every
    // spawn that consumes these notes.
    expect(formatAgentToolSurfaceNotes(surface)).toEqual([]);
  });
});

describe('formatConfigSurfaceNotes — the config audience hears one thing more', () => {
  it('given granted COMPUTE tools, should name the per-conversation gate this module cannot answer', () => {
    const surface = describeAgentToolSurface({
      enabledTools: ['bash'],
      sandboxEnabled: true,
      toolExposureMode: 'upfront',
      registeredToolNames: REGISTERED,
    });

    expect(formatConfigSurfaceNotes(surface).join(' ')).toContain('payer tier');
  });

  it('given only the chat-side session family granted, should say nothing — sessions are free on every plan', () => {
    const surface = describeAgentToolSurface({
      enabledTools: ['spawn_session'],
      sandboxEnabled: true,
      toolExposureMode: 'upfront',
      registeredToolNames: REGISTERED,
    });

    expect(formatConfigSurfaceNotes(surface).join(' ')).not.toContain('payer tier');
  });
});

/**
 * `generate_image` never passes through the allowlist at all:
 * `selectPageAgentTools` lifts it out BEFORE it and puts it back only for a
 * request whose composer toggle is on. A dispatched worker turn carries no
 * toggles, so a worker never gets it however its agent is configured —
 * reporting it as granted would be the same lie in a new place (codex review,
 * PR #2484). `web_search` is an ordinary tool the allowlist decides.
 */
describe('the composer-toggle tool is neither granted nor blocked', () => {
  const WITH_TOGGLES = [...REGISTERED, 'web_search', 'generate_image'];

  it('given it in enabledTools, should report it as runtime-conditional, and web_search as granted', () => {
    const surface = describeAgentToolSurface({
      enabledTools: ['read_page', 'web_search', 'generate_image'],
      sandboxEnabled: false,
      toolExposureMode: 'upfront',
      registeredToolNames: WITH_TOGGLES,
    });

    expect(surface.granted).toEqual(['read_page', 'web_search']);
    expect(surface.conditional).toEqual(['generate_image']);
    // Not a blocked config: the same agent works fine in a browser chat with
    // the toggle on, so a spawn must not refuse over it.
    expect(surface.blocked).toEqual([]);
  });

  it('given an UNCONFIGURED agent, should keep it out of the effective set too', () => {
    const surface = describeAgentToolSurface({
      enabledTools: null,
      sandboxEnabled: true,
      toolExposureMode: 'upfront',
      registeredToolNames: WITH_TOGGLES,
    });

    expect(surface.granted).toContain('web_search');
    expect(surface.granted).not.toContain('generate_image');
    expect(surface.conditional).toEqual(['generate_image']);
  });

  it('should say out loud that a dispatched worker never receives it', () => {
    const surface = describeAgentToolSurface({
      enabledTools: ['generate_image'],
      sandboxEnabled: false,
      toolExposureMode: 'upfront',
      registeredToolNames: WITH_TOGGLES,
    });

    const note = formatAgentToolSurfaceNotes(surface).join(' ');
    expect(note).toContain('composer toggle');
    expect(note).toContain('worker');
  });

  it('is always kept upfront — execute_tool would reject a tool added after the allowlist', () => {
    expect([...RUNTIME_TOGGLE_TOOL_NAMES].filter((name) => !ALWAYS_UPFRONT_TOOLS.has(name))).toEqual([]);
  });

  it('given search mode, should not call web_search deferred: its schema is always sent', () => {
    const surface = describeAgentToolSurface({
      enabledTools: ['web_search'],
      sandboxEnabled: false,
      toolExposureMode: 'search',
      registeredToolNames: WITH_TOGGLES,
    });

    expect(surface.granted).toEqual(['web_search']);
    expect(surface.deferred).toEqual([]);
  });
});

describe('toolSurfaceEcho', () => {
  it('given a configured agent, reports the effective list', () => {
    const surface = describeAgentToolSurface({
      enabledTools: ['read_page', 'bash'],
      sandboxEnabled: false,
      toolExposureMode: 'upfront',
      registeredToolNames: REGISTERED,
    });

    expect(toolSurfaceEcho(surface)).toMatchObject({
      effectiveTools: ['read_page'],
      effectiveToolsCount: 1,
      blockedTools: [{ tool: 'bash', gate: 'sandbox_disabled' }],
    });
  });

  it('given an UNRESTRICTED agent, reports null and a count — not a wall of ninety names', () => {
    // The block exists to show the DIVERGENCE from a stored list. An agent that
    // stored no list has none (`blockedTools` is empty by construction), so
    // listing everything it can call would be noise a model reads past on every
    // config write.
    const surface = describeAgentToolSurface({
      enabledTools: null,
      sandboxEnabled: true,
      toolExposureMode: 'search',
      registeredToolNames: REGISTERED,
    });

    const echo = toolSurfaceEcho(surface);
    expect(echo.effectiveTools).toBeNull();
    expect(echo.effectiveToolsCount).toBe(REGISTERED.length);
    expect(echo.blockedTools).toEqual([]);
    // NOT `[]` — in search mode this agent really does reach its non-core tools
    // through tool_search, and an empty array would claim otherwise.
    expect(echo.toolsReachedBySearch).toBeNull();
  });
});
