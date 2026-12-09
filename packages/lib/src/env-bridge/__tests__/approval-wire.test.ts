import { describe, expect, it } from 'vitest';
import {
  APPROVAL_UNPROVEN_MESSAGE,
  ENV_APPROVAL_READ_MAX_BASE64_CHARS,
  ENV_APPROVAL_SCOPES,
  ENV_APPROVAL_STDERR_MAX_CHARS,
  ENV_APPROVAL_STDOUT_MAX_CHARS,
  REQUEST_ENV_APPROVAL_TOOL_NAME,
  requestEnvApprovalInputSchema,
  requestEnvApprovalOutputSchema,
} from '../approval-wire';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { APPROVAL_SCOPES } from '../approval-scopes';

describe('the approval wire contract (LEN-40)', () => {
  it('names the tool and offers exactly the core\'s scopes', () => {
    expect(REQUEST_ENV_APPROVAL_TOOL_NAME).toBe('request_env_approval');
    expect(ENV_APPROVAL_SCOPES).toBe(APPROVAL_SCOPES);
  });

  it('reaches the browser without the approval core: its only env-bridge import is the scopes list', () => {
    const source = readFileSync(path.join(__dirname, '..', 'approval-wire.ts'), 'utf8');
    const imports = [...source.matchAll(/from '(\.[^']+)'/g)].map((match) => match[1]);
    expect(imports).toEqual(['../services/sandbox/environment-directory', './approval-scopes']);
  });

  it('takes one challengeId and an optional envId', () => {
    expect(requestEnvApprovalInputSchema.safeParse({ challengeId: 'ch_1' }).success).toBe(true);
    expect(requestEnvApprovalInputSchema.safeParse({ challengeId: '' }).success).toBe(false);
    expect(requestEnvApprovalInputSchema.safeParse({ challengeId: 'x'.repeat(129) }).success).toBe(false);
  });

  it('bounds the output at exactly the exported limits and rejects unknown keys', () => {
    const ok = { challengeId: 'ch_1', outcome: 'allowed' as const };
    expect(requestEnvApprovalOutputSchema.safeParse({ ...ok, stdout: 'x'.repeat(ENV_APPROVAL_STDOUT_MAX_CHARS) }).success).toBe(true);
    expect(requestEnvApprovalOutputSchema.safeParse({ ...ok, stdout: 'x'.repeat(ENV_APPROVAL_STDOUT_MAX_CHARS + 1) }).success).toBe(false);
    expect(requestEnvApprovalOutputSchema.safeParse({ ...ok, stderr: 'x'.repeat(ENV_APPROVAL_STDERR_MAX_CHARS + 1) }).success).toBe(false);
    expect(requestEnvApprovalOutputSchema.safeParse({ ...ok, read: { found: true, contentB64: 'QUFB'.repeat(ENV_APPROVAL_READ_MAX_BASE64_CHARS / 4), truncated: true } }).success).toBe(true);
    expect(requestEnvApprovalOutputSchema.safeParse({ ...ok, read: { found: true, contentB64: 'QUFB'.repeat(ENV_APPROVAL_READ_MAX_BASE64_CHARS / 4 + 1), truncated: true } }).success).toBe(false);
    expect(requestEnvApprovalOutputSchema.safeParse({ ...ok, scope: 'forever' }).success).toBe(false);
    expect(requestEnvApprovalOutputSchema.safeParse({ ...ok, restored: true }).success).toBe(false);
  });

  it('the approval_unproven message leads with the machine\'s reason and fits the error cap', () => {
    expect(APPROVAL_UNPROVEN_MESSAGE.startsWith('approval_unproven:')).toBe(true);
    expect(requestEnvApprovalOutputSchema.safeParse({ challengeId: 'ch_1', outcome: 'failed', error: APPROVAL_UNPROVEN_MESSAGE }).success).toBe(true);
  });
});
