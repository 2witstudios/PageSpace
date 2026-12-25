import { describe, test } from 'vitest';
import { assert } from 'riteway/vitest';
import { closedByRestore, sourceLabel, statusVariant } from './utils';

describe('what a restore took out of the drive', () => {
  test('closedByRestore names each kind with its count', () => {
    const answer = (closedWithRemovedRoles: object) => ({ counts: { closedWithRemovedRoles } });
    assert({
      given: 'a restore that closed several things, one thing, nothing, and an answer without counts',
      should: 'list only what was closed, or answer null',
      actual: [
        answer({ agents: 2, apiKeys: 1, invites: 0, shareLinks: 1 }),
        answer({ agents: 0, apiKeys: 0, invites: 3, shareLinks: 0 }),
        answer({ agents: 0, apiKeys: 0, invites: 0, shareLinks: 0 }),
        {},
      ].map(closedByRestore),
      expected: ['2 agents, 1 API key, and 1 share link', '3 invites', null, null],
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
