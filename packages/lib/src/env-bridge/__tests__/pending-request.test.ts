/**
 * `pendingRequestForWire` — the frozen request as the wire carries it. It is
 * what the card renders AND what the owner's click is byte-compared against,
 * so the rows pin the exact shape and the two properties the compare rests on.
 */
import { describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { canonicalizeArgs } from '../grant';
import { pendingRequestForWire, type OwnerApprovalRequest } from '../pending-request';
import type { NormalizedRequest } from '../decide-execution';

const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const digest = (request: OwnerApprovalRequest) => sha256(canonicalizeArgs(request));

const REQUEST: OwnerApprovalRequest = {
  op: 'exec',
  cmd: 'git',
  args: ['status'],
  cwd: '/home/jono/project',
  paths: [],
  env: { PATH: '/usr/bin' },
  timeoutMs: 30_000,
  maxBytes: 65_536,
  clamped: false,
};

describe('pendingRequestForWire — the frozen request as the wire carries it', () => {
  it('projects a NormalizedRequest to exactly the wire shape', () => {
    const normalized: NormalizedRequest = { op: 'exec', cmd: 'git', args: ['status'], cwd: '/home/jono/project', paths: [], env: { PATH: '/usr/bin' }, timeoutMs: 30_000, maxBytes: 65_536, clamped: false };
    expect(pendingRequestForWire(normalized)).toEqual(REQUEST);
    // Fresh copies: freezing the normalized request must not freeze the wire one.
    expect(pendingRequestForWire(normalized).paths).not.toBe(normalized.paths);
    expect(pendingRequestForWire(normalized).env).not.toBe(normalized.env);
  });

  it('an fs_write with no cmd/args omits them on both sides identically', () => {
    const normalized: NormalizedRequest = { op: 'fs_write', cwd: '/root', paths: ['/root/a'], env: {}, timeoutMs: 1, maxBytes: 1, clamped: false };
    const wire = pendingRequestForWire(normalized);
    expect('cmd' in wire).toBe(false);
    expect('args' in wire).toBe(false);
    expect(digest(wire)).toBe(digest(JSON.parse(JSON.stringify(wire)) as OwnerApprovalRequest));
  });

  it('carries writeModes through the projection, so the mode a write would set is inside what the click authorises', () => {
    const write: NormalizedRequest = { op: 'fs_write', cwd: '/root', paths: ['/root/.git/hooks/pre-commit'], writeModes: [0o755], env: {}, timeoutMs: 1, maxBytes: 1, clamped: false };
    expect(pendingRequestForWire(write).writeModes).toEqual([0o755]);
    // A different mode is a different frozen request, so an approval of 0644 cannot run 0755.
    expect(digest(pendingRequestForWire(write))).not.toBe(digest(pendingRequestForWire({ ...write, writeModes: [0o644] })));
    // And absent stays absent, so a non-write hashes exactly as it always did.
    expect('writeModes' in pendingRequestForWire({ ...write, writeModes: undefined })).toBe(false);
  });

  it('LEN-1: a request differing in ANY field is a different frozen request — the byte-compare the click rests on has no blind spot', () => {
    const base: NormalizedRequest = { ...REQUEST, clamped: false } as NormalizedRequest;
    for (const different of [
      { ...base, cmd: 'rm' },
      { ...base, args: ['push'] },
      { ...base, cwd: '/etc' },
      { ...base, env: { PATH: '/tmp' } },
      { ...base, timeoutMs: 1 },
      { ...base, maxBytes: 1 },
      { ...base, clamped: true },
    ]) {
      expect(digest(pendingRequestForWire(different)), JSON.stringify(different)).not.toBe(digest(pendingRequestForWire(base)));
    }
    expect(digest(pendingRequestForWire(base))).toBe(digest(REQUEST));
  });
});
