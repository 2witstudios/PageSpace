import { describe, it, expect } from 'vitest';
import { composeWakeupTurn, summarizeChanges, WAKEUP_DATA_PART_TYPE } from '../wakeup-message';

const SET_AT = new Date('2026-11-30T14:02:00.000Z');

describe('composeWakeupTurn — timed wakeup', () => {
  const turn = composeWakeupTurn({
    wakeupId: 'w1',
    kind: 'at',
    prompt: 'Check whether the deploy finished.',
    createdAt: SET_AT,
    createdBy: 'agent',
    timezone: 'Europe/London',
    changes: [],
    overflow: 0,
    targetTitles: [],
  });

  it('should tell the model this is its own scheduled wakeup, not the human typing', () => {
    expect(turn.text).toContain('Scheduled wakeup');
    expect(turn.text).toContain('Nobody typed this message');
    expect(turn.text).toContain('Check whether the deploy finished.');
    expect(turn.text).toContain('Mon, 30 Nov 2026, 14:02 (Europe/London)');
  });

  it('should carry a data part the transcript renders as the label', () => {
    expect(turn.dataPart).toEqual({
      type: WAKEUP_DATA_PART_TYPE,
      data: {
        wakeupId: 'w1',
        kind: 'at',
        setAt: '2026-11-30T14:02:00.000Z',
        createdBy: 'agent',
        prompt: 'Check whether the deploy finished.',
        changes: [],
        overflow: 0,
        targetTitles: [],
      },
    });
  });
});

describe('composeWakeupTurn — watch', () => {
  const changes = [
    { at: '2026-11-30T14:03:00.000Z', actor: 'Ada', operation: 'update', pageId: 'p1', title: 'Roadmap' },
    { at: '2026-11-30T14:04:00.000Z', actor: 'Ada', operation: 'update', pageId: 'p1', title: 'Roadmap' },
    { at: '2026-11-30T14:04:30.000Z', actor: 'Grace', operation: 'create', pageId: 'p2', title: 'Launch notes' },
  ];
  const turn = composeWakeupTurn({
    wakeupId: 'w2',
    kind: 'watch',
    prompt: 'Summarise what changed for me.',
    createdAt: SET_AT,
    createdBy: 'dream',
    timezone: null,
    changes,
    overflow: 4,
    targetTitles: ['Roadmap', 'Launch notes'],
  });

  it('should summarise who changed what, on which pages', () => {
    expect(turn.text).toContain('Watch triggered');
    expect(turn.text).toContain('Ada updated "Roadmap" (2 times)');
    expect(turn.text).toContain('Grace created "Launch notes"');
    expect(turn.text).toContain('and 4 more changes');
    expect(turn.text).toContain('Summarise what changed for me.');
  });

  it('should carry the changes into the label data', () => {
    expect(turn.dataPart.data).toMatchObject({ kind: 'watch', createdBy: 'dream', overflow: 4, targetTitles: ['Roadmap', 'Launch notes'] });
    expect(turn.dataPart.data.changes).toHaveLength(3);
  });
});

describe('summarizeChanges', () => {
  it('should group repeated changes by actor, operation and page, in first-seen order', () => {
    expect(
      summarizeChanges([
        { at: 'a', actor: 'Ada', operation: 'update', pageId: 'p1', title: 'Roadmap' },
        { at: 'b', actor: 'Bo', operation: 'trash', pageId: 'p3', title: null },
        { at: 'c', actor: 'Ada', operation: 'update', pageId: 'p1', title: 'Roadmap' },
      ]),
    ).toEqual(['Ada updated "Roadmap" (2 times)', 'Bo trashed a page']);
  });
});
