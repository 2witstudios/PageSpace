import { createElement as h, type ReactNode } from 'react';
import { renderToString } from 'react-dom/server';
import { describe, test, vi } from 'vitest';
import { assert } from 'riteway/vitest';
import { unreadCountClass } from '../../components/unread-count/unread-count-class';
import { messageGroupToggleClass, messageRowClass, messagesNoteClass, messageThreadsClass } from './messages-pane-class';

// next/link is the seam that prefetches: here it shows what it was handed.
vi.mock('@/imago/routing/link', () => ({
  default: ({ href, prefetch, children, ...rest }: { href: string; prefetch?: boolean; children: ReactNode }) =>
    h('a', { href, 'data-prefetch': String(prefetch), ...rest }, children),
}));

const { channelNotes, directNotes, renderMessagesPane } = await import('./messages-pane.render');
type Section = Parameters<typeof renderMessagesPane>[0]['groups'][number]['section'];
type Row = Extract<Section, { status: 'ready' }>['rows'][number];
type Props = { readonly channels: Section; readonly direct: Section; readonly folded?: readonly string[] };

const launch: Row = {
  id: 'c1',
  kind: 'channel',
  name: 'launch',
  href: '/d1/messages/c1',
  avatarUrl: null,
  unreadCount: 2,
  selected: false,
};
const general: Row = { ...launch, id: 'c2', name: 'general', href: '/d1/messages/c2', unreadCount: 0 };
const grace: Row = {
  id: 'm1',
  kind: 'dm',
  name: 'Grace Hopper',
  href: '/dm/m1',
  avatarUrl: 'https://img/grace.png',
  unreadCount: 0,
  selected: false,
};

const html = (overrides: Partial<Props> = {}): string => {
  const { channels, direct, folded }: Props = {
    channels: { status: 'ready', rows: [launch, general] },
    direct: { status: 'ready', rows: [grace] },
    ...overrides,
  };
  const group = (key: string, label: string, section: Section, notes: typeof channelNotes) => ({
    key,
    label,
    section,
    notes,
    open: !(folded ?? []).includes(key),
    toggle: () => {},
  });
  return renderToString(
    renderMessagesPane({
      groups: [group('drive:d1', 'Channels', channels, channelNotes), group('direct', 'Direct messages', direct, directNotes)],
    }),
  );
};

/** The opening tag of the link to `href`. */
const linkTo = (markup: string, href: string): string => markup.match(new RegExp(`<a[^>]*href="${href}"[^>]*>`))?.[0] ?? '';

describe('renderMessagesPane()', () => {
  test('threads with new replies', () => {
    const label = (row: Row) => linkTo(html({ channels: { status: 'ready', rows: [row] } }), row.href).match(/aria-label="([^"]+)"/)?.[1];
    const open = html({ channels: { status: 'ready', rows: [{ ...general, selected: true, threadReplies: 3 }] } });
    assert({
      given: 'an unread channel with one such thread, a read one with two, one with none, and the open channel with three',
      should: 'say so in the name after any unread count, and keep the number on the open row',
      actual: [label({ ...launch, threadReplies: 1 }), label({ ...general, threadReplies: 2 }), label(general), open.includes(`${messageThreadsClass}">`) && open.includes('3</span>')],
      expected: ['launch, 2 unread, 1 thread with new replies', 'general, 2 threads with new replies', 'general', true],
    });
  });

  test('two groups', () => {
    const markup = html();
    assert({
      given: 'channels and direct messages',
      should: 'show a Channels group, then a Direct messages group, each labelled in sentence case by an open fold control',
      actual: [
        [...markup.matchAll(/<section aria-label="([^"]+)"><h2><button type="button" aria-expanded="([^"]+)" aria-label="([^"]+)" class="([^"]+)"/g)].map(
          ([, name, expanded, label, cls]) => [name, expanded, label, cls === messageGroupToggleClass],
        ),
        /uppercase/.test(markup),
        markup.indexOf('launch') < markup.indexOf('Grace Hopper'),
      ],
      expected: [
        [
          ['Channels', 'true', 'Channels', true],
          ['Direct messages', 'true', 'Direct messages', true],
        ],
        false,
        true,
      ],
    });
  });

  test('a folded group', () => {
    const markup = html({ folded: ['drive:d1'] });
    assert({
      given: 'the Channels group folded, with two unread in it',
      should: 'mark it collapsed, hide its rows, and carry its unread total on the label',
      actual: [
        markup.includes('aria-expanded="false" aria-label="Channels, 2 unread"'),
        markup.includes('/d1/messages/c1'),
        markup.includes(`<span class="${unreadCountClass}" aria-hidden="true">2</span>`),
        markup.includes('/dm/m1'),
      ],
      expected: [true, false, true, true],
    });
  });

  test('a folded group holding the open thread', () => {
    const markup = html({ folded: ['drive:d1'], channels: { status: 'ready', rows: [{ ...launch, selected: true }, general] } });
    assert({
      given: 'the open channel’s group folded',
      should: 'not count the open thread’s unread on the label',
      actual: [markup.includes('aria-label="Channels"'), markup.includes(unreadCountClass)],
      expected: [true, false],
    });
  });

  test('every row links to its thread, prefetched', () => {
    const markup = html();
    assert({
      given: 'a channel row and a DM row',
      should: 'link the channel to its drive messages route and the DM to its conversation, each prefetched',
      actual: ['/d1/messages/c1', '/d1/messages/c2', '/dm/m1'].map((href) => linkTo(markup, href).includes('data-prefetch="true"')),
      expected: [true, true, true],
    });
  });

  test('unread counts', () => {
    const markup = html();
    assert({
      given: 'a channel with two unread and rows with none',
      should: 'lift only that row, draw its count in the accent pill and put the count in its name',
      actual: [
        linkTo(markup, '/d1/messages/c1').includes(`class="${messageRowClass({ selected: false, unread: true })}"`),
        linkTo(markup, '/d1/messages/c1').includes('aria-label="launch, 2 unread"'),
        markup.match(new RegExp(`<span class="${unreadCountClass}" aria-hidden="true">(\\d+)</span>`, 'g'))?.length,
        markup.includes(`<span class="${unreadCountClass}" aria-hidden="true">2</span>`),
        linkTo(markup, '/d1/messages/c2').includes(`class="${messageRowClass({ selected: false, unread: false })}"`),
        linkTo(markup, '/d1/messages/c2').includes('aria-label="general"'),
      ],
      expected: [true, true, 1, true, true, true],
    });
  });

  test('a DM with unread', () => {
    const markup = html({ direct: { status: 'ready', rows: [{ ...grace, unreadCount: 3 }] } });
    assert({
      given: 'a conversation with three unread',
      should: 'count them on its row too',
      actual: [linkTo(markup, '/dm/m1').includes('aria-label="Grace Hopper, 3 unread"'), markup.includes('aria-hidden="true">3</span>')],
      expected: [true, true],
    });
  });

  test('the open thread', () => {
    const markup = html({
      channels: { status: 'ready', rows: [{ ...launch, selected: true }, general] },
    });
    assert({
      given: 'the open channel, which still has unread',
      should: 'mark it current with the soft accent tint, and not draw its count while it is being read',
      actual: [
        linkTo(markup, '/d1/messages/c1').includes('aria-current="page"'),
        linkTo(markup, '/d1/messages/c1').includes(`class="${messageRowClass({ selected: true, unread: true })}"`),
        linkTo(markup, '/d1/messages/c2').includes('aria-current'),
        markup.includes(unreadCountClass),
      ],
      expected: [true, true, false, false],
    });
  });

  test('glyphs', () => {
    const markup = html();
    assert({
      given: 'a channel and a person',
      should: 'draw the channel with the hash glyph and the person with their avatar',
      actual: [
        /<a[^>]*href="\/d1\/messages\/c1"[^>]*><svg[^>]*lucide-hash/.test(markup),
        /<a[^>]*href="\/dm\/m1"[^>]*><span[^>]*><img src="https:\/\/img\/grace.png"/.test(markup),
      ],
      expected: [true, true],
    });
  });

  test('states', () => {
    const note = (text: string, role?: string) =>
      `<p${role ? ` role="${role}"` : ''} class="${messagesNoteClass}">${text}</p>`;
    const cases: Array<[string, Partial<Props>, string]> = [
      ['channels loading', { channels: { status: 'loading' } }, note('Loading channels…', 'status')],
      ['channels failing', { channels: { status: 'error', retry: () => {} } }, note('Could not load channels.', 'alert')],
      ['no channels', { channels: { status: 'ready', rows: [] } }, note('No channels yet.')],
      ['DMs loading', { direct: { status: 'loading' } }, note('Loading direct messages…', 'status')],
      ['DMs failing', { direct: { status: 'error', retry: () => {} } }, note('Could not load direct messages.', 'alert')],
      ['no DMs', { direct: { status: 'ready', rows: [] } }, note('No direct messages yet.')],
    ];
    assert({
      given: 'each group loading, failing or empty',
      should: 'keep the section and its label, and say why it has no rows',
      actual: cases.map(([name, overrides]) => {
        const markup = html(overrides);
        return [name, markup.includes('aria-label="Channels"') && markup.includes('aria-label="Direct messages"')];
      }),
      expected: cases.map(([name]) => [name, true]),
    });
    assert({
      given: 'each of those states',
      should: 'show its note',
      actual: cases.map(([name, overrides]) => [name, html(overrides).includes(cases.find(([n]) => n === name)?.[2] ?? '?')]),
      expected: cases.map(([name]) => [name, true]),
    });
  });

  test('a failed section offers to ask again', () => {
    const markup = html({ channels: { status: 'error', retry: () => {} } });
    assert({
      given: 'channels that failed and DMs that loaded',
      should: 'offer Try again only in the failed section',
      actual: markup.match(/>Try again</g)?.length ?? 0,
      expected: 1,
    });
  });
});

describe('renderMessagesPane() agent marker (Agent Signup Phase 2c)', () => {
  test('a DM with an agent', () => {
    const markup = html({ direct: { status: 'ready', rows: [{ ...grace, name: 'PageSpace Support', accountType: 'agent' }] } });
    assert({
      given: 'a DM row whose other person is an agent account',
      should: 'draw the agent marker in the row, after the unchanged name',
      actual: /PageSpace Support<\/span><span[^>]*aria-label="AI agent account"/.test(markup),
      expected: true,
    });
  });

  test('a DM with a person', () => {
    assert({
      given: 'DM rows of people, typed or not',
      should: 'draw no agent marker',
      actual: html({ direct: { status: 'ready', rows: [grace, { ...grace, id: 'm2', accountType: 'human' }] } }).includes('AI agent account'),
      expected: false,
    });
  });
});

describe('renderMessagesPane() with row menus (IMX-6.4)', () => {
  test('each row carries its ⋯ beside its link', () => {
    const markup = renderToString(
      renderMessagesPane({
        groups: [
          { key: 'direct', label: 'Direct messages', open: true, toggle: () => {}, notes: directNotes, section: { status: 'ready', rows: [grace] } },
        ],
        menuFor: () => [[{ kind: 'action', key: 'mark-read', label: 'Mark as read', onSelect: () => {} }]],
      }),
    );
    assert({
      given: 'a DM row and a menu for it',
      should: 'draw the row as a group list item holding the link and an "Actions for <name>" ⋯',
      actual: [
        /<li class="group touch-callout-none flex items-center gap-1">/.test(markup),
        linkTo(markup, '/dm/m1') !== '',
        /aria-label="Actions for Grace Hopper"/.test(markup),
      ],
      expected: [true, true, true],
    });
  });
});
