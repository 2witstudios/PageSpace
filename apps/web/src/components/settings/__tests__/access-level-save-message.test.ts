/**
 * What the settings row says after a computer's access level is saved
 * (LEN-8). The answer is the owner's only view of what the MACHINE did with
 * the level, so it may not claim more than the machine signed: a machine that
 * answered "I run nothing" is not reported as applying the chosen level, and a
 * machine that had already confirmed the level is not reported as unconfirmed.
 */
import { describe, it, expect } from 'vitest';
import { describeLevelSave } from '@pagespace/lib/env-bridge/access-level-row';

describe('describeLevelSave', () => {
  it('LEN-8: given the machine answered that it runs NOTHING, says that — never that the computer applies the chosen level', () => {
    const message = describeLevelSave('jono-macstudio', 'full_access', { machine: 'acknowledged', effectiveLevel: null });
    expect(message.kind).toBe('warn');
    expect(message.text).toMatch(/runs nothing/);
    expect(message.text).not.toMatch(/now applies/);
  });

  it('LEN-8: given the machine had already confirmed this very level and applies a lower one, says the lower one', () => {
    const message = describeLevelSave('jono-macstudio', 'full_access', { machine: 'already_acknowledged', effectiveLevel: 'ask_me' });
    expect(message.kind).toBe('warn');
    expect(message.text).toMatch(/now applies Ask me/);
  });

  it('LEN-8: given the machine confirmed the level and applies it, says so', () => {
    expect(describeLevelSave('jono-macstudio', 'ask_me', { machine: 'acknowledged', effectiveLevel: 'ask_me' })).toMatchObject({ kind: 'ok' });
  });

  it('given the machine has not confirmed the level, says so, and that PageSpace sends it again until it does — a connected machine hears on its next heartbeat, not only on its next connection', () => {
    for (const machine of ['unacknowledged', 'no_live_socket', 'delivery_in_flight'] as const) {
      const message = describeLevelSave('jono-macstudio', 'ask_me', { machine });
      expect(message.kind, machine).toBe('ok');
      expect(message.text, machine).toMatch(/has not confirmed it yet/);
      expect(message.text, machine).toMatch(/sends it again until it does/);
      expect(message.text, machine).not.toMatch(/next time it connects/);
    }
  });
});
