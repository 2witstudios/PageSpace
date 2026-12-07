/**
 * LEN-7 — one access level per computer, stored by PageSpace.
 *
 * The level is the ONE knob that replaces the three Desktop permission
 * switches and the "Operations PageSpace may request" checkboxes. These rows
 * pin the closed set, the labels every surface shows, the op list PageSpace
 * derives from a level, and the rule that a machine's own policy file can
 * lower the effective level and never raise it.
 */
import { describe, expect, it } from 'vitest';
import { ACCESS_LEVELS, ACCESS_LEVEL_LABELS, DEFAULT_ACCESS_LEVEL, accessLevelOps, effectiveAccessLevel, levelAllowsOp, terminalsStillAsk, lowerAccessLevel, ACCESS_LEVEL_SUMMARIES, FULL_ACCESS_WARNING } from '../access-level';
import type { MachinePolicy } from '../policy-types';

const policy = (over: Partial<MachinePolicy> = {}): MachinePolicy => ({ mode: 'ask', principals: ['u1'], ops: ['fs_read', 'fs_write'], roots: ['/p'], envAllowlist: [], maxBytes: 1, maxTimeoutMs: 1, ...over });

describe('the closed set of access levels', () => {
  it('offers exactly Files only, Ask me and Full access, and Ask me is the default', () => {
    expect([...ACCESS_LEVELS]).toEqual(['files_only', 'ask_me', 'full_access']);
    expect(DEFAULT_ACCESS_LEVEL).toBe('ask_me');
    expect(ACCESS_LEVEL_LABELS).toEqual({ files_only: 'Files only', ask_me: 'Ask me', full_access: 'Full access' });
  });
});

describe('accessLevelOps — the list of what PageSpace will sign, derived from the level', () => {
  it('Files only signs file operations only', () => {
    expect(accessLevelOps('files_only')).toEqual(['fs_read', 'fs_write']);
    expect(levelAllowsOp('files_only', 'fs_read')).toBe(true);
    expect(levelAllowsOp('files_only', 'exec')).toBe(false);
    expect(levelAllowsOp('files_only', 'pty_open')).toBe(false);
  });

  it('Ask me and Full access also sign commands and terminals', () => {
    expect(accessLevelOps('ask_me')).toEqual(['fs_read', 'fs_write', 'exec', 'pty_open']);
    expect(accessLevelOps('full_access')).toEqual(['fs_read', 'fs_write', 'exec', 'pty_open']);
  });
});

describe('effectiveAccessLevel — a policy file can lower the level and never raise it', () => {
  it('at Full access with commands and terminals pre-approved, the effective level is Full access', () => {
    expect(effectiveAccessLevel('full_access', policy({ ops: ['fs_read', 'fs_write', 'exec', 'pty_open'] }))).toBe('full_access');
    expect(effectiveAccessLevel('full_access', policy({ mode: 'allowlist', ops: ['fs_read', 'fs_write', 'exec', 'pty_open'] }))).toBe('full_access');
  });

  it('at Full access a policy without commands in its pre-approved operations keeps commands asking (LEN-8)', () => {
    expect(effectiveAccessLevel('full_access', policy())).toBe('ask_me');
    expect(effectiveAccessLevel('full_access', policy({ ops: ['fs_read', 'fs_write'] }))).toBe('ask_me');
    // Never raise, even with terminals listed but no commands.
    expect(effectiveAccessLevel('full_access', policy({ ops: ['fs_read', 'fs_write', 'pty_open'] }))).toBe('ask_me');
  });

  it('COMMANDS decide the level: at Full access a policy that pre-approves commands puts the computer at Full access even where it lists no terminal — never reported as Ask me while commands run silently', () => {
    expect(effectiveAccessLevel('full_access', policy({ ops: ['fs_read', 'fs_write', 'exec'] }))).toBe('full_access');
    expect(effectiveAccessLevel('full_access', policy({ mode: 'allowlist', ops: ['exec'] }))).toBe('full_access');
  });

  it('terminalsStillAsk names the one question a Full access computer can still put: commands pre-approved, pty_open not', () => {
    expect(terminalsStillAsk('full_access', policy({ ops: ['fs_read', 'fs_write', 'exec'] }))).toBe(true);
    expect(terminalsStillAsk('full_access', policy({ ops: ['fs_read', 'fs_write', 'exec', 'pty_open'] }))).toBe(false);
    // Not at any other level, where terminals ask for the ordinary reason and the level already says so.
    expect(terminalsStillAsk('ask_me', policy({ ops: ['fs_read', 'fs_write', 'exec'] }))).toBe(false);
    expect(terminalsStillAsk('full_access', policy())).toBe(false);
    expect(terminalsStillAsk('full_access', null)).toBe(false);
  });

  it('never raises: a policy that pre-approves commands stays at Ask me while the level is Ask me', () => {
    expect(effectiveAccessLevel('ask_me', policy({ ops: ['fs_read', 'fs_write', 'exec', 'pty_open'] }))).toBe('ask_me');
    expect(effectiveAccessLevel('ask_me', policy({ mode: 'allowlist', ops: ['fs_read', 'fs_write', 'exec', 'pty_open'] }))).toBe('ask_me');
  });

  it('a policy that refuses commands outright lowers the level to Files only', () => {
    expect(effectiveAccessLevel('full_access', policy({ mode: 'allowlist', ops: ['fs_read', 'fs_write'] }))).toBe('files_only');
    expect(effectiveAccessLevel('files_only', policy({ ops: ['fs_read', 'fs_write', 'exec', 'pty_open'] }))).toBe('files_only');
  });

  it('a missing policy or mode deny means nothing runs', () => {
    expect(effectiveAccessLevel('full_access', null)).toBe('none');
    expect(effectiveAccessLevel('full_access', policy({ mode: 'deny' }))).toBe('none');
  });
});

describe('lowerAccessLevel — the lower of two levels', () => {
  it('returns the one that allows the less, whichever way round it is asked, and is the identity on equal levels', () => {
    expect(lowerAccessLevel('full_access', 'ask_me')).toBe('ask_me');
    expect(lowerAccessLevel('ask_me', 'full_access')).toBe('ask_me');
    expect(lowerAccessLevel('ask_me', 'files_only')).toBe('files_only');
    expect(lowerAccessLevel('files_only', 'ask_me')).toBe('files_only');
    expect(lowerAccessLevel('files_only', 'full_access')).toBe('files_only');
    expect(lowerAccessLevel('full_access', 'full_access')).toBe('full_access');
    expect(lowerAccessLevel('files_only', 'files_only')).toBe('files_only');
  });
});

describe('the Full access wording — what the always-ask list reads, and what it does not', () => {
  it('the summary and the warning both say that a terminal is not examined, and neither claims the list covers one', () => {
    expect(ACCESS_LEVEL_SUMMARIES.full_access).toMatch(/a terminal is not examined/i);
    expect(FULL_ACCESS_WARNING).toMatch(/reads commands and file writes only/);
    expect(FULL_ACCESS_WARNING).toMatch(/Nothing typed into a terminal is examined/);
    expect(FULL_ACCESS_WARNING).toMatch(/still asks, every time/);
    expect(FULL_ACCESS_WARNING).not.toMatch(/except for the short always-ask list/);
  });
});
