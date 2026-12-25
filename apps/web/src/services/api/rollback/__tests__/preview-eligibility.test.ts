import { describe, it } from 'vitest';
import { assert } from '@/test/riteway';
import {
  buildPreview,
  evaluateEligibility,
  evaluateCreateNoOp,
  isRoleChangeRecordedAsDrive,
  type EligibilityContext,
} from '../preview-eligibility';

function ctx(overrides: Partial<EligibilityContext> = {}): EligibilityContext {
  return {
    action: 'rollback',
    rollingBackRollback: false,
    effectiveOperation: 'update',
    isRollbackable: true,
    hasTargetValues: true,
    hasContentSnapshot: false,
    allowMissingTarget: false,
    ...overrides,
  };
}

describe('buildPreview', () => {
  it('fills defaults and applies overrides', () => {
    assert({
      given: 'a base plus a canExecute override',
      should: 'produce a full preview with defaults and the override applied',
      actual: buildPreview(
        { action: 'rollback', targetValues: { a: 1 }, changes: [], affectedResources: [] },
        { canExecute: true, reason: 'ok' }
      ),
      expected: {
        action: 'rollback',
        canExecute: true,
        reason: 'ok',
        warnings: [],
        hasConflict: false,
        conflictFields: [],
        requiresForce: false,
        isNoOp: false,
        currentValues: null,
        targetValues: { a: 1 },
        changes: [],
        affectedResources: [],
      },
    });
  });

  it.each([[true, true], [false, false]])('keeps the values out of a preview that cannot run (needs force: %s)', (requiresForce, showsChanges) => {
    const changes = [{ id: 'a', label: 'Title' }];
    const preview = buildPreview(
      { action: 'rollback', targetValues: { a: 1 }, changes, affectedResources: [{ type: 'page', id: 'p', title: 'Page' }] },
      { currentValues: { a: 2 }, requiresForce, reason: 'no' }
    );
    assert({
      given: `a preview that cannot run and ${requiresForce ? 'can be forced' : 'cannot be forced'}`,
      should: `leave out the values and resources, and ${showsChanges ? 'keep' : 'leave out'} the changes`,
      actual: preview,
      expected: {
        action: 'rollback', canExecute: false, reason: 'no', warnings: [], hasConflict: false, conflictFields: [], requiresForce, isNoOp: false,
        currentValues: null, targetValues: null, changes: showsChanges ? changes : [], affectedResources: [],
      },
    });
  });
});

describe('evaluateEligibility', () => {
  it('rejects a rollback-of-rollback with no source operation', () => {
    assert({
      given: 'a null effective operation while rolling back a rollback',
      should: 'reject with the rollback-specific reason',
      actual: evaluateEligibility(ctx({ effectiveOperation: null, rollingBackRollback: true })),
      expected: { kind: 'reject', reason: 'Rollback source operation not available' },
    });
  });

  it('rejects a regular activity with no effective operation', () => {
    assert({
      given: 'a null effective operation for a regular activity',
      should: 'reject with the generic reason',
      actual: evaluateEligibility(ctx({ effectiveOperation: null, rollingBackRollback: false })),
      expected: { kind: 'reject', reason: 'Operation not available' },
    });
  });

  it('rejects a non-rollbackable operation', () => {
    assert({
      given: 'an operation that is not rollbackable',
      should: 'reject naming the action and operation',
      actual: evaluateEligibility(ctx({ effectiveOperation: 'login', isRollbackable: false })),
      expected: { kind: 'reject', reason: "Cannot rollback 'login' operations" },
    });
  });

  it('rejects a missing-target rollback-of-rollback with the reapply reason', () => {
    assert({
      given: 'a rollback-of-rollback with no target, snapshot, or allowance',
      should: 'reject with the reapply reason',
      actual: evaluateEligibility(ctx({
        rollingBackRollback: true,
        hasTargetValues: false,
        hasContentSnapshot: false,
        allowMissingTarget: false,
      })),
      expected: { kind: 'reject', reason: 'No rollback state available to reapply' },
    });
  });

  it('rejects a missing-target regular rollback with the no-values reason', () => {
    assert({
      given: 'a regular rollback with no target, snapshot, or allowance',
      should: 'reject with the no-values reason',
      actual: evaluateEligibility(ctx({
        rollingBackRollback: false,
        hasTargetValues: false,
        hasContentSnapshot: false,
        allowMissingTarget: false,
      })),
      expected: { kind: 'reject', reason: 'No values to restore' },
    });
  });

  it('proceeds for a create even with no target values', () => {
    assert({
      given: 'a create operation with no target values',
      should: 'proceed (create needs no previous state)',
      actual: evaluateEligibility(ctx({
        effectiveOperation: 'create',
        hasTargetValues: false,
        hasContentSnapshot: false,
        allowMissingTarget: false,
      })),
      expected: { kind: 'proceed' },
    });
  });

  it('proceeds when target values are present', () => {
    assert({
      given: 'an update with target values',
      should: 'proceed',
      actual: evaluateEligibility(ctx({ hasTargetValues: true })),
      expected: { kind: 'proceed' },
    });
  });

  it('proceeds when only a content snapshot is present', () => {
    assert({
      given: 'no target values but a content snapshot',
      should: 'proceed',
      actual: evaluateEligibility(ctx({ hasTargetValues: false, hasContentSnapshot: true })),
      expected: { kind: 'proceed' },
    });
  });

  it('proceeds when the operation allows a missing target', () => {
    assert({
      given: 'no target or snapshot but the operation allows a missing target',
      should: 'proceed',
      actual: evaluateEligibility(ctx({
        hasTargetValues: false,
        hasContentSnapshot: false,
        allowMissingTarget: true,
      })),
      expected: { kind: 'proceed' },
    });
  });
});

describe('evaluateCreateNoOp', () => {
  const base = {
    shouldBeTrashed: true,
    hasUndoGroup: false,
    allowUndoGroupSkip: false,
    trashedReason: 'Page is already in trash',
    restoredReason: 'Page is already restored',
  };

  it('is not a no-op when current state differs from target', () => {
    assert({
      given: 'the create is not already in its desired state',
      should: 'return not-noop',
      actual: evaluateCreateNoOp({ ...base, isCreateNoOp: false }),
      expected: { kind: 'not-noop' },
    });
  });

  it('is silently skippable inside an undo group when allowed', () => {
    assert({
      given: 'a create no-op inside an undo group where skipping is allowed (page)',
      should: 'return skippable',
      actual: evaluateCreateNoOp({ ...base, isCreateNoOp: true, hasUndoGroup: true, allowUndoGroupSkip: true }),
      expected: { kind: 'skippable' },
    });
  });

  it('errors on a create no-op outside an undo group (already trashed)', () => {
    assert({
      given: 'a create no-op outside an undo group where it is already trashed',
      should: 'error with the trashed reason',
      actual: evaluateCreateNoOp({ ...base, isCreateNoOp: true, shouldBeTrashed: true, hasUndoGroup: false, allowUndoGroupSkip: true }),
      expected: { kind: 'error', reason: 'Page is already in trash' },
    });
  });

  it('errors on a create no-op outside an undo group (already restored)', () => {
    assert({
      given: 'a create no-op outside an undo group where it is already restored',
      should: 'error with the restored reason',
      actual: evaluateCreateNoOp({ ...base, isCreateNoOp: true, shouldBeTrashed: false, hasUndoGroup: false, allowUndoGroupSkip: true }),
      expected: { kind: 'error', reason: 'Page is already restored' },
    });
  });

  it('errors on a create no-op inside an undo group when skipping is disallowed (drive)', () => {
    assert({
      given: 'a create no-op inside an undo group but skipping is disallowed (drive)',
      should: 'error rather than silently skip',
      actual: evaluateCreateNoOp({ ...base, isCreateNoOp: true, shouldBeTrashed: true, hasUndoGroup: true, allowUndoGroupSkip: false }),
      expected: { kind: 'error', reason: 'Page is already in trash' },
    });
  });
});

describe('isRoleChangeRecordedAsDrive', () => {
  const createdAt = new Date('2026-01-01T00:00:00.000Z');
  const after = (ms: number) => new Date(createdAt.getTime() + ms);
  const update = { resourceType: 'drive', operation: 'update', isAiGenerated: true, resourceTitle: 'Team — role "Editor"', timestamp: after(3_600_000) };
  const create = { ...update, operation: 'create', isAiGenerated: false, resourceTitle: null };

  it.each([
    ['an AI entry of a drive with the title of a role change', update, true],
    ['an AI entry with a role name on two lines', { ...update, resourceTitle: 'Team — role "Edi\ntor"' }, true],
    ['an AI entry with another title', { ...update, resourceTitle: 'Team' }, false],
    ['an AI entry without a title', { ...update, resourceTitle: null }, false],
    ['the title of a role change on an entry that is not the AI\'s', { ...update, isAiGenerated: false }, false],
    ['the title of a role change on an entry of a page', { ...update, resourceType: 'page' }, false],
    ['a creation logged long after the drive was made', create, true],
    ['an AI creation without a title logged long after the drive was made', { ...create, isAiGenerated: true }, true],
    ['a creation logged just over a minute after the drive was made', { ...create, timestamp: after(60_001) }, true],
    ['a creation logged a minute after the drive was made', { ...create, timestamp: after(60_000) }, false],
    ['an AI creation with the drive\'s title, logged as the drive was made', { ...create, isAiGenerated: true, resourceTitle: 'Team', timestamp: after(0) }, false],
    ['a late creation of a page', { ...create, resourceType: 'page' }, false],
  ])('tells %s', (given, activity, expected) => {
    assert({ given, should: `answer ${expected}`, actual: isRoleChangeRecordedAsDrive(activity, { createdAt }), expected });
  });
});
