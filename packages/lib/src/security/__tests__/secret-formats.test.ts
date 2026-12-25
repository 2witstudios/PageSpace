import { describe, expect, it } from 'vitest';
import { generateToken } from '../../auth/token-utils';
import { findLiteralSecrets } from '../../callable-tools/callable-tool-core';
import { holdsKnownSecret, replaceKnownTokens } from '../secret-formats';

const LONG = 'aB3x'.repeat(10);

describe('known secret formats', () => {
  it.each(['mcp', 'ps_at', 'ps_rt', 'ps_refresh', 'ps_device', 'ps_magic', 'ps_share', 'ps_stepup'])('knows a real PageSpace %s token', (prefix) => {
    const { token } = generateToken(prefix);
    expect(holdsKnownSecret(`x ${token} y`)).toBe(true);
    expect(replaceKnownTokens(`x ${token} y`, '*')).toBe('x * y');
  });

  it.each([
    `sk-ant-${LONG}`, `sk-${LONG}`, `sk-proj-${LONG}`, `ghp_${LONG}`, `github_pat_${LONG}`, `AKIA${'A1B2'.repeat(4)}`, `ASIA${'A1B2'.repeat(4)}`, `xoxb-${LONG}`, `AIza${LONG.slice(0, 35)}`, `sk_live_${LONG}`, `rk_live_${LONG}`,
  ])('knows what a saved tool may not contain: %s', (key) => {
    expect(findLiteralSecrets(key)).not.toEqual([]);
    expect(replaceKnownTokens(key, '*')).toBe('*');
  });

  it.each([`vercel_blob_rw_${LONG}`, `AGE-SECRET-KEY-1${'QP3Z'.repeat(14)}`])('knows %s', (key) => expect(replaceKnownTokens(key, '*')).toBe('*'));

  it('knows a private key', () => expect(holdsKnownSecret('-----BEGIN OPENSSH PRIVATE KEY-----\n')).toBe(true));

  it.each(['sk-learn-something-very-long-name', 'mcp_server_v2_configuration', 'ps_session_storage', 'npm_config_registry', 'task-list-item-with-a-long-name', 'hf_dataset', '.sk-fading-circle-dot-10 { color: red }', `pk_live_${LONG}`, 'hf_model_7b_instruct_v2', 'npm_lifecycle_event_2024', 'risk-assessment-2024-report', 'a1b2c3d4'])(
    'does not take %s for one', (text) => expect(holdsKnownSecret(text)).toBe(false));

  it('stays quick on long hostile text', () => {
    for (const unit of ['sk-', 'sk-a', 'eyJ', 'eyJaaaa.', 'SG.', 'SG.aaaaaaaaaaaaaaaa-', 'eyJaaaa-', 'eyJaaaa.aaaa-', 'mcp_', 'ps_a_', 'xapp-a', 'a']) {
      const started = Date.now();
      replaceKnownTokens(unit.repeat(1_000_000 / unit.length), '*');
      expect(Date.now() - started, unit).toBeLessThan(1_500);
    }
  });
});
