import { describe, expect, test, beforeEach, vi } from 'vitest';

const findFirst = vi.fn();
const setSpy = vi.fn();
const execute = vi.fn();
const getHomeDrive = vi.fn();
const moveProfileToMemoryPages = vi.fn();

const tx = {
  execute: (...args: unknown[]) => execute(...args),
  query: { pages: { findFirst: (...args: unknown[]) => findFirst(...args) } },
  update: () => ({
    set: (values: { content?: string }) => {
      setSpy(values);
      return { where: () => Promise.resolve() };
    },
  }),
};

vi.mock('@pagespace/db/db', () => ({
  db: { transaction: (fn: (t: unknown) => unknown) => fn(tx) },
}));
vi.mock('@pagespace/db/operators', () => ({
  eq: vi.fn((field: unknown, value: unknown) => ({ field, value })),
  sql: vi.fn((strings: TemplateStringsArray, ...values: unknown[]) => ({ strings, values })),
}));
vi.mock('@pagespace/db/schema/core', () => ({ pages: { id: 'id' } }));
vi.mock('../../services/drive-service', () => ({
  getHomeDrive: (...args: unknown[]) => getHomeDrive(...args),
}));
vi.mock('../../memory/memory-pages', () => ({
  moveProfileToMemoryPages: (...args: unknown[]) => moveProfileToMemoryPages(...args),
}));

import { recordOnboardingContext } from '../onboarding-memory';

const CONTEXT = {
  scaleLabel: 'a small business or a tight team',
  firstRequest: 'Help me run my landscaping business',
};
const written = () => setSpy.mock.calls[0][0].content as string;

beforeEach(() => {
  vi.clearAllMocks();
  getHomeDrive.mockResolvedValue({ id: 'drive1' });
  moveProfileToMemoryPages.mockResolvedValue({ bioPageId: 'bio1' });
  findFirst.mockResolvedValue({ content: '' });
});

describe('recordOnboardingContext', () => {
  test('writes what the user said into About You, so the "it remembers" promise is true', async () => {
    await expect(recordOnboardingContext('u1', CONTEXT)).resolves.toEqual({ written: true });
    expect(written()).toContain('Help me run my landscaping business');
    expect(written()).toContain('a small business or a tight team');
  });

  test('given no scale, should save the first request on its own', async () => {
    await expect(recordOnboardingContext('u1', { firstRequest: CONTEXT.firstRequest })).resolves.toEqual({ written: true });
    expect(written()).toContain('What they came here to do: Help me run my landscaping business');
    expect(written()).not.toContain('undefined');
    expect(written().match(/^- /gm)).toHaveLength(1);
  });

  test('locks the page row so two concurrent completions cannot clobber each other', async () => {
    await recordOnboardingContext('u1', CONTEXT);
    // Without FOR UPDATE both requests read the same content and the later
    // whole-content write silently discards the earlier block.
    const locked = execute.mock.calls.some((call) =>
      JSON.stringify(call[0]?.strings ?? '').includes('FOR UPDATE'),
    );
    expect(locked).toBe(true);
  });

  test('moves the content lock, so an open editor cannot save over the block', async () => {
    await recordOnboardingContext('u1', CONTEXT);
    const { contentRevision } = setSpy.mock.calls[0][0] as { contentRevision?: { strings: string[] } };
    expect(contentRevision?.strings.join('')).toContain('+ 1');
  });

  test('preserves content the user or another agent already wrote', async () => {
    findFirst.mockResolvedValue({ content: '# About You\n\nI prefer blunt feedback.\n' });
    await recordOnboardingContext('u1', CONTEXT);
    expect(written()).toContain('I prefer blunt feedback.');
  });

  test('replaces its own previous block instead of stacking duplicates on a re-run', async () => {
    findFirst.mockResolvedValue({
      content:
        '<!-- pagespace:onboarding:start -->\n\n- What they came here to do: an older answer\n<!-- pagespace:onboarding:end -->\n',
    });
    await recordOnboardingContext('u1', CONTEXT);
    expect(written()).not.toContain('an older answer');
    expect(written().match(/pagespace:onboarding:start/g)).toHaveLength(1);
  });

  test('never eats user prose that merely starts with the same words', async () => {
    // The exact regression the delimiters exist for: a heading-prefix match
    // would delete from here to the next heading, taking the user's notes.
    findFirst.mockResolvedValue({
      content: '## From onboarding notes\n\nMy own notes about onboarding customers.\n',
    });
    await recordOnboardingContext('u1', CONTEXT);
    expect(written()).toContain('My own notes about onboarding customers.');
    expect(written()).toContain('## From onboarding notes');
  });

  test('leaves an unterminated marker alone rather than guessing where it ended', async () => {
    findFirst.mockResolvedValue({
      content: '<!-- pagespace:onboarding:start -->\n\nhand-edited, no end marker\n',
    });
    await recordOnboardingContext('u1', CONTEXT);
    expect(written()).toContain('hand-edited, no end marker');
  });

  test('a request containing the end marker cannot close the block early', async () => {
    // Without neutralizing, this text terminates the owned block mid-way; the
    // NEXT run then strips only as far as the injected marker and leaves stale
    // content stranded inside the page.
    await recordOnboardingContext('u1', {
      ...CONTEXT,
      firstRequest: 'note to self <!-- pagespace:onboarding:end --> and more',
    });
    const body = written();
    expect(body.match(/pagespace:onboarding:end/g)).toHaveLength(1);
    expect(body.indexOf('pagespace:onboarding:end')).toBeGreaterThan(body.indexOf('note to self'));
    expect(body).toContain('and more');
  });

  test('a re-run after a marker-injecting request still replaces cleanly', async () => {
    findFirst.mockResolvedValue({
      content:
        '<!-- pagespace:onboarding:start -->\n\n- What they came here to do: sneaky <!-- pagespace:onboarding:end --> tail\n<!-- pagespace:onboarding:end -->\n',
    });
    await recordOnboardingContext('u1', CONTEXT);
    expect(written()).not.toContain('sneaky');
    expect(written()).not.toContain('tail');
    expect(written().match(/pagespace:onboarding:start/g)).toHaveLength(1);
  });

  test('writes nothing when the request is blank rather than recording an empty promise', async () => {
    await expect(
      recordOnboardingContext('u1', { ...CONTEXT, firstRequest: '   ' }),
    ).resolves.toEqual({ written: false });
    expect(setSpy).not.toHaveBeenCalled();
  });

  test('writes nothing when the user has no Home drive rather than throwing mid-onboarding', async () => {
    getHomeDrive.mockResolvedValue(null);
    await expect(recordOnboardingContext('u1', CONTEXT)).resolves.toEqual({ written: false });
    expect(setSpy).not.toHaveBeenCalled();
  });
});
