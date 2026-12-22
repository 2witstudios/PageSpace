import { describe, test } from 'vitest';
import { assert } from 'riteway/vitest';
import { crumbsOf, driveIdOf, isCollaborative } from './page-head-model';
import { crumbClass, crumbLinkClass } from './page-head-class';

describe('crumbsOf() (IMC-1.9)', () => {
  test('the path from the breadcrumbs route', () => {
    assert({
      given: 'ancestors and the page itself',
      should: 'name each step, the last one the page',
      actual: crumbsOf([{ id: 'launch', title: 'Launch' }, { id: 'plan', title: 'Q4 Launch Plan' }], 'plan', 'DOCUMENT'),
      expected: [
        { id: 'launch', label: 'Launch', current: false, href: null },
        { id: 'plan', label: 'Q4 Launch Plan', current: true, href: null },
      ],
    });
  });

  test('each parent links to its page (IMX-6.11)', () => {
    assert({
      given: 'a page two folders deep in a known drive',
      should: 'link each parent to its page under Files, and leave the page itself unlinked',
      actual: crumbsOf(
        [{ id: 'launch', title: 'Launch' }, { id: 'q4', title: 'Q4' }, { id: 'plan', title: 'Plan' }],
        'plan',
        'DOCUMENT',
        'drive 1',
      ).map((crumb) => crumb.href),
      expected: ['/drive%201/files/launch', '/drive%201/files/q4', null],
    });
  });

  test('a channel', () => {
    assert({
      given: 'a channel page',
      should: 'write its own step #name, as tabs do',
      actual: crumbsOf([{ id: 'launch', title: 'Launch' }, { id: 'ops', title: 'launch-ops' }], 'ops', 'CHANNEL').map((crumb) => crumb.label),
      expected: ['Launch', '#launch-ops'],
    });
  });

  test('not loaded, or another page’s trail', () => {
    assert({
      given: 'no trail yet, and a stale trail for a different page',
      should: 'show no crumbs rather than the wrong ones',
      actual: [crumbsOf(undefined, 'plan', 'DOCUMENT'), crumbsOf([{ id: 'x', title: 'X' }], 'plan', 'DOCUMENT')],
      expected: [[], []],
    });
  });
});

describe('isCollaborative()', () => {
  test('presence only on collaborative pages (SPEC v3)', () => {
    assert({
      given: 'every page type',
      should: 'show presence on doc, sheet, code, canvas, task list and channel only',
      actual: ['DOCUMENT', 'SHEET', 'CODE', 'CANVAS', 'TASK_LIST', 'CHANNEL', 'FOLDER', 'FILE', 'AI_CHAT'].map(isCollaborative),
      expected: [true, true, true, true, true, true, false, false, false],
    });
  });
});

describe('driveIdOf() (IMC-9.3)', () => {
  test('the drive a page belongs to, from the page route', () => {
    assert({
      given: 'a page body with its drive id',
      should: 'return the drive id, or null without one',
      actual: [driveIdOf({ driveId: 'd1' }), driveIdOf(undefined), driveIdOf({ title: 'x' })],
      expected: ['d1', null, null],
    });
  });
});

describe('crumb classes', () => {
  test('exact strings', () => {
    assert({
      given: 'a parent crumb, its link and the page’s own crumb',
      should: 'keep parents muted, underline a parent link on hover and focus, and set the page in ink',
      actual: [crumbClass(false), crumbLinkClass, crumbClass(true)],
      expected: [
        'flex-none text-ink-muted',
        'flex-none rounded-sm text-ink-muted no-underline hover:text-ink hover:underline focus-visible:text-ink',
        'min-w-0 truncate font-semibold text-ink',
      ],
    });
  });
});
