import { describe, test } from 'vitest';
import { assert } from 'riteway/vitest';
import { buildDiffSummary, notPutBackByRestore, removedByRestore, sourceLabel, statusVariant } from './utils';

describe('what a restore took out of the drive', () => {
  test('removedByRestore names each role with who held it', () => {
    assert({
      given: 'a restore that removed two roles in use, one that removed none, and an answer without counts',
      should: 'list the roles with their holders, or answer null',
      actual: [
        { counts: { removedRoles: [{ name: 'Readers', holders: { people: 2, agents: 1 } }, { name: 'Guests', holders: { shareLinks: 1 } }] } },
        { counts: { removedRoles: [] } },
        {},
      ].map(removedByRestore),
      expected: ['Readers (2 people and 1 agent); Guests (1 share link)', null, null],
    });
  });
});

describe('who did not come back', () => {
  test('notPutBackByRestore names them', () => {
    assert({
      given: 'a restore that left two people out, one whose names could not be read, one that left out nobody, and an answer without counts',
      should: 'say how many, and who when it is known, or null',
      actual: [
        { counts: { notPutBack: ['a', 'b'] }, notPutBackNames: ['Ana', 'Ben'] },
        { counts: { notPutBack: ['a', 'b'] }, notPutBackNames: [] },
        { counts: { notPutBack: [] }, notPutBackNames: [] },
        {},
      ].map(notPutBackByRestore),
      expected: ['2 people (Ana, Ben)', '2 people', null, null],
    });
  });
});

describe('backup source and status pills', () => {
  test('sourceLabel names each source the way the board does', () => {
    assert({
      given: 'each backup source',
      should: 'show Manual, Scheduled, Safety snapshot and System',
      actual: ['manual', 'scheduled', 'pre_restore', 'system'].map(sourceLabel),
      expected: ['Manual', 'Scheduled', 'Safety snapshot', 'System'],
    });
  });

  test('statusVariant maps ready, failed and pending to their pill styles', () => {
    assert({
      given: 'the three backup statuses',
      should: 'give ready the default pill, failed the destructive one and pending the secondary one',
      actual: ['ready', 'failed', 'pending'].map(statusVariant),
      expected: ['default', 'destructive', 'secondary'],
    });
  });
});

describe('what a restore would change', () => {
  test('buildDiffSummary counts it', () => {
    assert({
      given: 'a diff with one page of each kind, and an empty one',
      should: 'add created and overwritten pages, and count the others',
      actual: [
        {
          toCreate: [{ pageId: 'a', title: 'A', type: 'document' }],
          toOverwrite: [{ pageId: 'b', title: 'B', type: 'document', currentHash: null, backupHash: 'h' }],
          toOrphan: [{ pageId: 'c', title: 'C' }],
          unchanged: [{ pageId: 'd' }],
        },
        { toCreate: [], toOverwrite: [], toOrphan: [], unchanged: [] },
      ].map(buildDiffSummary),
      expected: [
        { total: 2, orphanCount: 1, unchangedCount: 1 },
        { total: 0, orphanCount: 0, unchangedCount: 0 },
      ],
    });
  });
});
