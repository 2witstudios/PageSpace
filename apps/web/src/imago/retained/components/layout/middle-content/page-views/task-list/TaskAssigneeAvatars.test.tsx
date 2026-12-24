// @vitest-environment jsdom
import { createElement } from 'react';
import { afterEach, describe, test } from 'vitest';
import { assert } from 'riteway/vitest';
import { mount, unmountAll } from '@/imago/ui/test-support/dom';
import { AssigneeAvatars, assigneeAvatars, initialsOf } from './TaskAssigneeAvatars';
import type { TaskAssigneeData } from '@/components/layout/middle-content/page-views/task-list/task-list-types';

afterEach(unmountAll);

const userRow = (id: string, name: string | null): TaskAssigneeData => ({
  id,
  taskId: 't',
  userId: `user-${id}`,
  agentPageId: null,
  user: { id: `user-${id}`, name, image: null },
});

const agentRow = (id: string, title: string | null): TaskAssigneeData => ({
  id,
  taskId: 't',
  userId: null,
  agentPageId: `agent-${id}`,
  agentPage: { id: `agent-${id}`, title, type: 'AI_CHAT' },
});

describe('assigneeAvatars', () => {
  test('lists people and agents from the assignee rows, in order', () => {
    assert({
      given: 'a task with a person and an agent assigned',
      should: 'return both, marked as user and agent',
      actual: assigneeAvatars({ assignees: [userRow('1', 'Dana Whitfield'), agentRow('2', 'Launch Agent')] }).map(
        ({ kind, name }) => ({ kind, name }),
      ),
      expected: [
        { kind: 'user', name: 'Dana Whitfield' },
        { kind: 'agent', name: 'Launch Agent' },
      ],
    });
  });

  test('falls back to the legacy single assignee when no row resolves', () => {
    assert({
      given: 'no assignee rows but a legacy assigned agent',
      should: 'return the legacy agent as the one avatar',
      actual: assigneeAvatars({
        assignees: [],
        assignee: null,
        assigneeAgent: { id: 'a1', title: 'Research Agent', type: 'AI_CHAT' },
      }).map(({ kind, name }) => ({ kind, name })),
      expected: [{ kind: 'agent', name: 'Research Agent' }],
    });
  });

  test('is empty for a task with nobody assigned', () => {
    assert({
      given: 'a task with no assignees at all',
      should: 'return no avatars',
      actual: assigneeAvatars({ assignees: [], assignee: null, assigneeAgent: null }),
      expected: [],
    });
  });
});

describe('initialsOf', () => {
  test('takes the first letters of the first two words', () => {
    assert({
      given: 'a full name with three words',
      should: 'use the first two initials, upper-cased',
      actual: initialsOf('dana whitfield jones'),
      expected: 'DW',
    });
  });

  test('falls back to a question mark for a blank name', () => {
    assert({
      given: 'a blank name',
      should: 'show a question mark',
      actual: initialsOf('   '),
      expected: '?',
    });
  });
});

describe('AssigneeAvatars', () => {
  test('draws people with initials and agents as their named orbs, capped at three', () => {
    const container = mount(
      createElement(AssigneeAvatars, {
        task: {
          assignees: [
            userRow('1', 'Dana Whitfield'),
            agentRow('2', 'Launch Agent'),
            userRow('3', 'Sam Okafor'),
            userRow('4', 'Priya Raman'),
          ],
        },
      }),
    );
    const shown = [...container.querySelectorAll('[title]')].map((node) => node.getAttribute('title'));
    const agentOrbs = [...container.querySelectorAll('[data-imago-orb]')].map((node) => node.parentElement?.getAttribute('title'));
    assert({
      given: 'four assignees on a card',
      should: 'show the first three, with the agent drawn as its orb',
      actual: { shown, agentOrbs },
      expected: { shown: ['Dana Whitfield', 'Launch Agent', 'Sam Okafor'], agentOrbs: ['Launch Agent'] },
    });
  });
});

describe('assigneeAvatars() — AI agent accounts (Agent Signup 2c)', () => {
  test('marks an agent account person and leaves a human unchanged', () => {
    const rows: TaskAssigneeData[] = [
      { ...userRow('1', 'Ada'), user: { id: 'user-1', name: 'Ada', image: null, accountType: 'human' } },
      { ...userRow('2', 'Helper'), user: { id: 'user-2', name: 'Helper', image: null, accountType: 'agent' } },
    ];
    assert({
      given: 'a human and an AI agent account on a task, in rows and as the legacy assignee',
      should: 'mark only the agent account\'s name',
      actual: [
        assigneeAvatars({ assignees: rows, assignee: null, assigneeAgent: null }).map((entry) => entry.name),
        assigneeAvatars({ assignees: [], assignee: { id: 'u', name: 'Helper', image: null, accountType: 'agent' }, assigneeAgent: null }).map((entry) => entry.name),
      ],
      expected: [['Ada', 'Helper (AI agent)'], ['Helper (AI agent)']],
    });
  });
});
