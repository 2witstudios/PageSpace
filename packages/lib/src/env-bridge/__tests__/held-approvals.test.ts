import { describe, it, expect } from 'vitest';
import { heldApprovals, reconcileApprovalMirror, summarizeHeldApproval, MAX_HELD_APPROVALS, MAX_HELD_APPROVALS_BYTES, MAX_HELD_APPROVAL_SUBJECTS, MAX_HELD_SUBJECT_CHARS, type HeldApproval, type MirrorRowView } from '../held-approvals';
import type { DurableApproval } from '../approval-scopes';

const NOW = 1_000_000;
const row = (over: Partial<DurableApproval> = {}): DurableApproval => ({ approvalId: 'ch_1', envId: 'env-1', userId: 'u1', op: 'exec', subject: 'exec:/usr/bin/git', scope: 'until_revoked', createdAt: 10, expiresAt: null, ...over });

describe('heldApprovals — what the daemon attests in its hello', () => {
  it('given several subject rows of one click, should send one approval carrying every subject', () => {
    const held = heldApprovals([row(), row({ subject: 'exec:/usr/bin/grep' })], 'env-1', NOW);
    expect(held).toEqual({ complete: true, entries: [{ id: 'ch_1', userId: 'u1', op: 'exec', scope: 'until_revoked', subjects: ['exec:/usr/bin/git', 'exec:/usr/bin/grep'], subjectCount: 2, createdAt: 10, expiresAt: null }] });
  });

  it('given rows of another env in the same machine-wide file, should send only this env\'s', () => {
    const held = heldApprovals([row(), row({ approvalId: 'other', envId: 'env-2' })], 'env-1', NOW);
    expect(held.entries.map((e) => e.id)).toEqual(['ch_1']);
  });

  it('given an expired row, should not send it — the machine does not honour it either', () => {
    expect(heldApprovals([row({ scope: '30d', expiresAt: NOW })], 'env-1', NOW).entries).toEqual([]);
  });

  it('given chat and session rows (process memory), should send them too', () => {
    const held = heldApprovals([row({ approvalId: 'a', scope: 'chat', conversationId: 'c1' }), row({ approvalId: 'b', scope: 'session' })], 'env-1', NOW);
    expect(held.entries.map((e) => [e.id, e.scope])).toEqual([['a', 'chat'], ['b', 'session']]);
  });

  it('given more approvals than the bound, should send the newest and say the list is not complete', () => {
    const rows = Array.from({ length: MAX_HELD_APPROVALS + 1 }, (_, i) => row({ approvalId: `ch_${i}`, createdAt: i }));
    const held = heldApprovals(rows, 'env-1', NOW);
    expect(held.complete).toBe(false);
    expect(held.entries).toHaveLength(MAX_HELD_APPROVALS);
    expect(held.entries[0]!.id).toBe(`ch_${MAX_HELD_APPROVALS}`);
    expect(held.entries.some((e) => e.id === 'ch_0')).toBe(false);
  });

  it('given long multi-byte subjects, should stop at the UTF-8 byte budget and say the list is not complete — the hello must always fit a frame', () => {
    const wide = (i: number) => `file:/${'文'.repeat(249)}${i}`; // 3 bytes per character
    const rows = Array.from({ length: MAX_HELD_APPROVALS }, (_, i) => Array.from({ length: MAX_HELD_APPROVAL_SUBJECTS }, (_, j) => row({ approvalId: `ch_${i}`, createdAt: i, subject: wide(j) }))).flat();
    const held = heldApprovals(rows, 'env-1', NOW);
    expect(held.complete).toBe(false);
    expect(held.entries.length).toBeLessThan(MAX_HELD_APPROVALS);
    expect(Buffer.byteLength(JSON.stringify(held), 'utf8')).toBeLessThanOrEqual(MAX_HELD_APPROVALS_BYTES + 64);
  });

  it('given a row the server would refuse (an id past its bound), should leave it out and say the list is not complete — never a malformed hello', () => {
    const held = heldApprovals([row(), row({ approvalId: 'x'.repeat(300) })], 'env-1', NOW);
    expect(held.entries.map((e) => e.id)).toEqual(['ch_1']);
    expect(held.complete).toBe(false);
  });

  it('given more subjects than the bound, should send the first ones and count them all', () => {
    const rows = Array.from({ length: MAX_HELD_APPROVAL_SUBJECTS + 3 }, (_, i) => row({ subject: `exec:/bin/p${i}` }));
    const [entry] = heldApprovals(rows, 'env-1', NOW).entries;
    expect(entry!.subjects).toHaveLength(MAX_HELD_APPROVAL_SUBJECTS);
    expect(entry!.subjectCount).toBe(MAX_HELD_APPROVAL_SUBJECTS + 3);
  });

  it('given an overlong subject, should clip it with an ellipsis to the bound', () => {
    const [entry] = heldApprovals([row({ subject: `file:/${'a'.repeat(400)}` })], 'env-1', NOW).entries;
    expect(entry!.subjects[0]).toHaveLength(MAX_HELD_SUBJECT_CHARS);
    expect(entry!.subjects[0]!.endsWith('…')).toBe(true);
  });
});

describe('summarizeHeldApproval — the list line for an approval found on the computer', () => {
  it('should render each kind of subject as a person reads it', () => {
    expect(summarizeHeldApproval({ op: 'exec', subjects: ['exec:/usr/bin/git', 'builtin:cd', 'exact:sha256:ab'], subjectCount: 3 })).toBe('exec: /usr/bin/git, cd (shell built-in), one exact command line');
    expect(summarizeHeldApproval({ op: 'fs_write', subjects: ['root:/work', 'file:/work/.git/hooks/pre-commit'], subjectCount: 4 })).toBe('fs_write: files in /work, /work/.git/hooks/pre-commit and 2 more');
  });
});

describe('reconcileApprovalMirror — the mirror follows the machine, never the reverse', () => {
  const now = new Date(NOW);
  const held = (over: Partial<HeldApproval> = {}): HeldApproval => ({ id: 'ch_1', userId: 'u1', op: 'exec', scope: 'until_revoked', subjects: ['exec:/usr/bin/git'], subjectCount: 1, createdAt: 10, expiresAt: null, ...over });
  const mirror = (over: Partial<MirrorRowView> = {}): MirrorRowView => ({ id: 'ch_1', expiresAt: null, revokedAt: null, createdAt: new Date(NOW - 10), origin: 'click', ...over });

  it('given an approval the machine holds and the mirror lacks (a minted one), should add it', () => {
    expect(reconcileApprovalMirror({ mirror: [], held: { complete: true, entries: [held()] }, now })).toEqual({ add: [held()], align: [], drop: [] });
  });

  it('given a mirror row the machine no longer holds, should drop it', () => {
    expect(reconcileApprovalMirror({ mirror: [mirror({ id: 'gone' })], held: { complete: true, entries: [] }, now })).toEqual({ add: [], align: [], drop: ['gone'] });
  });

  it('given a row written after the hello arrived (a click recorded while the sync ran), should not drop it', () => {
    expect(reconcileApprovalMirror({ mirror: [mirror({ id: 'fresh', createdAt: new Date(NOW + 1) })], held: { complete: true, entries: [] }, now }).drop).toEqual([]);
  });

  it('given a computer row dated in the future by a fast machine clock, should still drop it when the machine no longer holds it', () => {
    expect(reconcileApprovalMirror({ mirror: [mirror({ id: 'skewed', origin: 'computer', createdAt: new Date(NOW + 7_200_000) })], held: { complete: true, entries: [] }, now }).drop).toEqual(['skewed']);
  });

  it('given an incomplete held list, should add but drop nothing', () => {
    const plan = reconcileApprovalMirror({ mirror: [mirror({ id: 'unseen' })], held: { complete: false, entries: [held()] }, now });
    expect(plan).toEqual({ add: [held()], align: [], drop: [] });
  });

  it('given a revoked row — acknowledged or not — should leave it to the revoke replay, held or not', () => {
    const revoked = mirror({ revokedAt: new Date(5) });
    expect(reconcileApprovalMirror({ mirror: [revoked], held: { complete: true, entries: [held()] }, now })).toEqual({ add: [], align: [], drop: [] });
    expect(reconcileApprovalMirror({ mirror: [revoked], held: { complete: true, entries: [] }, now })).toEqual({ add: [], align: [], drop: [] });
  });

  it('given a held row the mirror had hidden (expired by an earlier sync or a restart), should restore the machine expiry', () => {
    const plan = reconcileApprovalMirror({ mirror: [mirror({ expiresAt: new Date(NOW - 1) })], held: { complete: true, entries: [held()] }, now });
    expect(plan).toEqual({ add: [], align: [{ id: 'ch_1', expiresAt: null, scope: 'until_revoked' }], drop: [] });
  });

  it('given a held row whose expiry already matches, should change nothing', () => {
    const plan = reconcileApprovalMirror({ mirror: [mirror({ expiresAt: new Date(NOW + 50) })], held: { complete: true, entries: [held({ scope: '30d', expiresAt: NOW + 50 })] }, now });
    expect(plan).toEqual({ add: [], align: [], drop: [] });
  });

  it('given a held entry already past its expiry and no mirror row, should not add it', () => {
    expect(reconcileApprovalMirror({ mirror: [], held: { complete: true, entries: [held({ expiresAt: NOW })] }, now })).toEqual({ add: [], align: [], drop: [] });
  });

  it('given a held entry already past its expiry whose mirror row still shows it in force, should align the row to that expiry (CodeRabbit on #3118)', () => {
    const plan = reconcileApprovalMirror({ mirror: [mirror({ expiresAt: new Date(NOW + 1000) })], held: { complete: true, entries: [held({ scope: '30d', expiresAt: NOW - 1 })] }, now });
    expect(plan).toEqual({ add: [], align: [{ id: 'ch_1', expiresAt: new Date(NOW - 1), scope: '30d' }], drop: [] });
  });

  it('given an already-expired click row the machine does not hold, should not drop it again — it is the owner\'s record', () => {
    expect(reconcileApprovalMirror({ mirror: [mirror({ expiresAt: new Date(NOW - 1) })], held: { complete: true, entries: [] }, now }).drop).toEqual([]);
  });

  it('given an expired computer row the machine does not hold, should drop it so expired found rows do not pile up (CodeRabbit on #3118)', () => {
    expect(reconcileApprovalMirror({ mirror: [mirror({ id: 'old', origin: 'computer', expiresAt: new Date(NOW - 1) })], held: { complete: true, entries: [] }, now }).drop).toEqual(['old']);
    expect(reconcileApprovalMirror({ mirror: [mirror({ id: 'old', origin: 'computer', expiresAt: new Date(NOW - 1) })], held: { complete: false, entries: [] }, now }).drop).toEqual([]);
  });

  it('given a click row stamped in the hello\'s own millisecond, should not drop it — it may be newer than the list (CodeRabbit on #3118)', () => {
    expect(reconcileApprovalMirror({ mirror: [mirror({ id: 'same-tick', createdAt: new Date(NOW) })], held: { complete: true, entries: [] }, now }).drop).toEqual([]);
  });
});
