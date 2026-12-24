// @vitest-environment jsdom
import { act } from 'react';
import type { Editor } from '@tiptap/react';
import { afterEach, beforeEach, describe, test, vi } from 'vitest';
import { assert } from 'riteway/vitest';
import { ImagoSWRProvider } from '@/imago/api/swr-provider';
import { click, mount, press, typeInto, unmountAll } from '../../test-support/dom';
import { createInitialState } from '../../store/state';
import { setUiState } from '../../store/store';
import { pressFind } from '@/imago/ui/test-support/press-find';
import { fakeWeb, type FakeRoute } from '@/imago/ui/test-support/fake-web';
import { statusConfig, taskItem, taskListResponse } from '../task-model/fixtures';
import type { TaskItemResponse } from '../task-model/task';
import { TaskListView } from './task-list-view';

// Statuses and Workflows are classic's dialogs, covered where they live; the list does not need them here.
vi.mock('./task-list-tools', () => ({ TaskListTools: () => null }));

const DRIVE = 'GET /api/drives/d1/pages?ls=true&recursive=true';
const L1 = 'GET /api/pages/l1/tasks?limit=200&offset=0';
const PAGE_P = 'GET /api/pages/page-p/tasks?limit=200&offset=0';

/** Drive d1 holds list l1 "Launch": parent p (open subtask a) and leaf z. */
const routes = (overrides: Record<string, FakeRoute> = {}): Record<string, FakeRoute> => ({
  [DRIVE]: () =>
    Response.json({
      mode: 'ls',
      pages: [{ id: 'l1', title: 'Launch', type: 'TASK_LIST', hasChildren: true, isTaskLinked: false }],
    }),
  [L1]: () =>
    Response.json(
      taskListResponse([
        taskItem('p', { title: 'Plan launch', subTaskCount: 1, position: 0 }),
        taskItem('z', { title: 'Book venue', position: 1 }),
      ]),
    ),
  [PAGE_P]: () => Response.json(taskListResponse([taskItem('a', { title: 'Draft copy' })])),
  'GET /api/pages/l1/permissions/check': () =>
    Response.json({ canView: true, canEdit: true, canShare: false, canDelete: true }),
  ...overrides,
});

beforeEach(() => {
  setUiState(createInitialState());
  localStorage.clear();
});

afterEach(unmountAll);

/**
 * Waits for `check` to pass, letting React flush between tries: an update
 * made inside one long act() would only land when that act ended.
 */
const settle = async (check: () => void): Promise<void> => {
  for (let tries = 0; tries < 100; tries += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    try {
      check();
      return;
    } catch {
      // Not yet: flush again.
    }
  }
  check();
};

/**
 * The injected clock: local noon on 14 March 2025, whatever the zone. A day
 * long past, so a view that read the machine's clock instead would fail.
 */
const NOON = new Date(2025, 2, 14, 12);
const clock = () => NOON;
const todayAt = (hour: number) => new Date(2025, 2, 14, hour).toISOString();
const yesterday = new Date(2025, 2, 13, 12).toISOString();

const open = async (viewerId = 'u-1', table: Record<string, FakeRoute> = routes()) => {
  const web = fakeWeb(table);
  const container = mount(
    <ImagoSWRProvider client={web.client}>
      <TaskListView driveId="d1" pageId="l1" viewerId={viewerId} clock={clock} live={false} />
    </ImagoSWRProvider>,
  );
  await settle(() => {
    // Loaded: the strip is up, the body is no longer the loading message, and edits are allowed.
    if (!container.querySelector('[role="toolbar"]')) throw new Error('no strip');
    if (container.textContent?.includes('Loading tasks…')) throw new Error('not loaded');
    if (!container.querySelector('[data-add-root], [data-capture], [data-column]')) throw new Error('not editable');
  });
  return { web, container };
};

const radio = (container: HTMLElement, name: string) =>
  [...container.querySelectorAll<HTMLButtonElement>('[role="radio"]')].find((button) => button.textContent === name);

const checked = (container: HTMLElement) =>
  container.querySelector('[role="radio"][aria-checked="true"]')?.textContent;

describe('TaskListView', () => {
  test('an open list', async () => {
    const { container } = await open();
    assert({
      given: 'a task list opened in a drive',
      should: 'meter every loaded task in the strip and show the Tree view by default',
      actual: {
        progress: container.querySelector('[role="progressbar"]')?.getAttribute('aria-label'),
        view: checked(container),
        group: container.querySelector('[role="radiogroup"]')?.getAttribute('aria-label'),
        tree: container.querySelector('ul')?.getAttribute('aria-label'),
      },
      expected: {
        progress: '0 of 3 tasks done',
        view: 'Tree',
        group: 'View',
        tree: 'Launch tasks',
      },
    });
  });

  test('⌘F opens the filter, the list’s own find', async () => {
    const { container } = await open();
    const field = () => container.querySelector<HTMLInputElement>('input[type="search"]');
    const before = field();
    const swallowed = pressFind();
    await settle(() => {
      if (field() === null || document.activeElement !== field()) throw new Error('not focused');
    });
    assert({
      given: 'a loaded list with its filter folded away, then the find key',
      should: 'open Filter tasks with the caret in it and keep the browser’s find closed',
      actual: [before, field()?.getAttribute('aria-label'), swallowed],
      expected: [null, 'Filter tasks', true],
    });
  });

  test('⌘F again selects what was typed in the filter', async () => {
    const { container } = await open();
    const field = () => container.querySelector<HTMLInputElement>('input[type="search"]');
    pressFind();
    await settle(() => {
      if (document.activeElement !== field()) throw new Error('not focused');
    });
    const typed = field();
    if (typed === null) throw new Error('no filter');
    typeInto(typed, 'venue');
    typed.setSelectionRange(5, 5);
    pressFind();
    await settle(() => {
      if (typed.selectionStart === typed.selectionEnd) throw new Error('not selected');
    });
    assert({
      given: '“venue” typed in the filter, then the find key again',
      should: 'select it, ready to be replaced',
      actual: [typed.value, typed.selectionStart, typed.selectionEnd],
      expected: ['venue', 0, 5],
    });
  });

  test('⌘F where there is no list to filter', async () => {
    const web = fakeWeb({ ...routes(), [L1]: () => Response.json({ error: 'no' }, { status: 404 }) });
    const container = mount(
      <ImagoSWRProvider client={web.client}>
        <TaskListView driveId="d1" pageId="l1" viewerId="u-1" clock={clock} live={false} />
      </ImagoSWRProvider>,
    );
    await settle(() => {
      if (!container.textContent?.includes('Back to Tasks')) throw new Error('not refused yet');
    });
    assert({
      given: 'a list that was not found, then the find key',
      should: 'leave the key to the browser’s own find',
      actual: pressFind(),
      expected: false,
    });
  });

  test('ticking a task', async () => {
    let served = 'pending';
    const { web, container } = await open('u-1', {
      ...routes(),
      [L1]: () =>
        Response.json(
          taskListResponse([
            taskItem('p', { title: 'Plan launch', subTaskCount: 1, position: 0 }),
            taskItem('z', { title: 'Book venue', position: 1, status: served }),
          ]),
        ),
      'PATCH /api/pages/l1/tasks/z': ({ body }) => {
        served = (body as { status: string }).status;
        return Response.json(taskItem('z', { status: served }));
      },
    });
    const box = () => container.querySelector('[aria-label="Complete Book venue"]');
    click(box() as HTMLButtonElement);
    await settle(() => {
      if (box()?.getAttribute('aria-checked') !== 'true') throw new Error('not ticked');
    });
    assert({
      given: 'a leaf ticked in the Tree view',
      should: 'PATCH it to the list’s done status with the CSRF token and show it done',
      actual: { writes: web.writes(), checked: box()?.getAttribute('aria-checked') },
      expected: {
        writes: [{ method: 'PATCH', url: '/api/pages/l1/tasks/z', csrf: 'tok-1', body: { status: 'completed' } }],
        checked: 'true',
      },
    });
  });

  test('a parent with an open subtask', async () => {
    const { web, container } = await open();
    click(container.querySelector('[aria-label="Complete Plan launch"]') as HTMLButtonElement);
    await settle(() => {
      if (!container.querySelector('[role="status"]')) throw new Error('no notice');
    });
    assert({
      given: 'a parent ticked while its subtask is open',
      should: 'refuse under its row in the server’s words, leave it open and write nothing',
      actual: {
        notice: container.querySelector('li[data-task="p"] > [role="status"]')?.textContent,
        checked: container.querySelector('[aria-label="Complete Plan launch"]')?.getAttribute('aria-checked'),
        writes: web.writes().length,
      },
      expected: {
        notice: 'Complete all sub-tasks first (1 of 1 remaining)',
        checked: 'false',
        writes: 0,
      },
    });
  });

  test('expanding and adding a subtask', async () => {
    const { web, container } = await open('u-1', {
      ...routes(),
      'POST /api/pages/page-p/tasks': ({ body }) =>
        Response.json(taskItem('b', { title: (body as { title: string }).title }), { status: 201 }),
    });
    click(container.querySelector('[aria-label="Toggle Plan launch"]') as HTMLButtonElement);
    const shown = container.querySelector('li[data-task="a"]') !== null;
    const add = [...container.querySelectorAll<HTMLButtonElement>('li[data-task="p"] > ul > li:last-child button')].find(
      (button) => button.textContent === 'Add subtask',
    );
    if (add) click(add);
    const field = container.querySelector<HTMLInputElement>('input[aria-label="Add subtask"]');
    if (field) {
      typeInto(field, 'Proofread');
      press(field, 'Enter');
    }
    await settle(() => {
      if (web.writes().length === 0) throw new Error('not sent');
    });
    assert({
      given: 'a parent expanded, then a subtask added inline',
      should: 'show its subtasks and POST the new one to the parent’s own page',
      actual: { shown, writes: web.writes() },
      expected: {
        shown: true,
        writes: [{ method: 'POST', url: '/api/pages/page-p/tasks', csrf: 'tok-1', body: { title: 'Proofread' } }],
      },
    });
  });

  test('closing a parent while its new subtask is being saved', async () => {
    let answer: () => void = () => {};
    const held = new Promise<void>((resolve) => {
      answer = resolve;
    });
    let created = false;
    const { web, container } = await open('u-1', routes({
      [PAGE_P]: () =>
        Response.json(taskListResponse([
          taskItem('a', { title: 'Draft copy' }),
          ...(created ? [taskItem('b', { title: 'Proofread', position: 1 })] : []),
        ])),
      'POST /api/pages/page-p/tasks': async () => {
        await held;
        created = true;
        return Response.json(taskItem('b', { title: 'Proofread' }), { status: 201 });
      },
    }));
    const toggle = () => container.querySelector('[aria-label="Toggle Plan launch"]') as HTMLButtonElement;
    click(toggle());
    click([...container.querySelectorAll<HTMLButtonElement>('li[data-task="p"] > ul > li:last-child button')].find(
      (button) => button.textContent === 'Add subtask',
    ) as HTMLButtonElement);
    const field = container.querySelector('input[aria-label="Add subtask"]') as HTMLInputElement;
    typeInto(field, 'Proofread');
    press(field, 'Enter');
    await settle(() => {
      if (web.writes().length === 0) throw new Error('not sent');
    });
    click(toggle());
    const closed = toggle().getAttribute('aria-expanded');
    answer();
    // The list is read again once the save is answered: wait for that, then for React.
    await settle(() => {
      if (web.count(PAGE_P) < 2) throw new Error('not read again');
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    const after = toggle().getAttribute('aria-expanded');
    click(toggle());
    assert({
      given: 'a parent closed before the server answered for its new subtask',
      should: 'stay closed, and show the subtask when opened again',
      actual: { closed, after, subtasks: [...container.querySelectorAll('li[data-task="p"] li[data-task]')].map((li) => li.getAttribute('data-task')) },
      expected: { closed: 'false', after: 'false', subtasks: ['a', 'b'] },
    });
  });

  test('adding a first subtask from a leaf row', async () => {
    let created = false;
    const { web, container } = await open('u-1', routes({
      [L1]: () => Response.json(taskListResponse([
        taskItem('z', { title: 'Book venue', subTaskCount: created ? 1 : 0 }),
      ])),
      'GET /api/pages/page-z/tasks?limit=200&offset=0': () =>
        Response.json(taskListResponse([taskItem('b', { title: 'Check capacity' })])),
      'POST /api/pages/page-z/tasks': () => {
        created = true;
        return Response.json(taskItem('b', { title: 'Check capacity' }), { status: 201 });
      },
    }));
    const row = container.querySelector('li[data-task="z"]');
    const add = row?.querySelector<HTMLButtonElement>('button[aria-label="Add subtask"]');
    if (!add || !add.querySelector('svg') || add.textContent !== '') throw new Error('expected an icon-only first-subtask control');
    click(add);
    const field = row?.querySelector<HTMLInputElement>('input[aria-label="Add subtask"]');
    if (field == null) throw new Error('missing inline field');
    typeInto(field, 'Check capacity');
    press(field, 'Enter');

    await settle(() => {
      if (!container.querySelector('li[data-task="z"] li[data-task="b"]')) throw new Error('subtask is not visible');
    });
    assert({
      given: 'a task with no subtasks and no separate task page open',
      should: 'create its first subtask and reveal it on the board',
      actual: web.writes(),
      expected: [{ method: 'POST', url: '/api/pages/page-z/tasks', csrf: 'tok-1', body: { title: 'Check capacity' } }],
    });
  });

  test.each([
    { row: 'p', kind: 'a closed task with subtasks' },
    { row: 'z', kind: 'a task with no subtasks' },
  ])('adding two subtasks in a row from the + on $kind', async ({ row }) => {
    const posted: string[] = [];
    const url = `/api/pages/page-${row}/tasks`;
    const first = row === 'p' ? [taskItem('a', { title: 'Draft copy' })] : [];
    const { container } = await open('u-1', routes({
      [L1]: () => Response.json(taskListResponse([
        taskItem('p', { title: 'Plan launch', subTaskCount: 1, position: 0 }),
        taskItem('z', { title: 'Book venue', subTaskCount: row === 'z' ? posted.length : 0, position: 1 }),
      ])),
      [`GET ${url}?limit=200&offset=0`]: () =>
        Response.json(taskListResponse([...first, ...posted.map((title, at) => taskItem(`new-${at}`, { title, position: at + 1 }))])),
      [`POST ${url}`]: ({ body }) => {
        const { title } = body as { title: string };
        posted.push(title);
        return Response.json(taskItem(`new-${posted.length - 1}`, { title }), { status: 201 });
      },
    }));
    const inOpenedRow = () => container.querySelector(`li[data-task="${row}"] > ul input[aria-label="Add subtask"]`);
    click(container.querySelector(`li[data-task="${row}"] button[aria-label="Add subtask"]`) as HTMLButtonElement);
    const plus = container.querySelector(`li[data-task="${row}"] input[aria-label="Add subtask"]`) as HTMLInputElement;
    typeInto(plus, 'One');
    press(plus, 'Enter');
    await settle(() => {
      if (inOpenedRow() === null) throw new Error('no field in the opened row');
    });
    const focused = document.activeElement === inOpenedRow();
    const next = inOpenedRow() as HTMLInputElement;
    typeInto(next, 'Two');
    press(next, 'Enter');
    await settle(() => {
      if (posted.length < 2) throw new Error('second not sent');
    });
    assert({
      given: 'a title added from the row’s +, then a second typed straight away',
      should: 'carry on in the opened row’s own field, and add both',
      actual: { focused, posted },
      expected: { focused: true, posted: ['One', 'Two'] },
    });
  });

  test('opening a task whose + was left before anything opened', async () => {
    const { container } = await open('u-1');
    click(container.querySelector('li[data-task="p"] button[aria-label="Add subtask"]') as HTMLButtonElement);
    const plus = container.querySelector('li[data-task="p"] input[aria-label="Add subtask"]') as HTMLInputElement;
    typeInto(plus, 'Unsent');
    click(container.querySelector('[aria-label="Toggle Plan launch"]') as HTMLButtonElement);
    assert({
      given: 'a title typed but not added, then the task opened with its caret',
      should: 'show the subtasks with the add field at rest',
      actual: {
        shown: container.querySelector('li[data-task="a"]') !== null,
        field: container.querySelector('input[aria-label="Add subtask"]'),
      },
      expected: { shown: true, field: null },
    });
  });

  test('displaying assignee photos and initials in task rows', async () => {
    const { container } = await open('u-1', routes({
      [L1]: () => Response.json(taskListResponse([taskItem('z', {
        assignees: [
          { id: '1', taskId: 'z', userId: 'ada', agentPageId: null, user: { id: 'ada', name: 'Ada', image: '/api/avatar/ada/photo.png' } },
          { id: '2', taskId: 'z', userId: 'lin', agentPageId: null, user: { id: 'lin', name: 'Lin', image: null } },
        ],
      })])),
    }));
    const faces = container.querySelector('[aria-label="Assigned to Ada, Lin"]');
    const picture = faces?.querySelector('img');
    assert({
      given: 'a row with one assignee with a photo and one without',
      should: 'show the supplied image and the other assignee’s initial',
      actual: [picture?.getAttribute('src'), faces?.querySelector('[aria-hidden="true"]')?.textContent],
      expected: ['/api/avatar/ada/photo.png', 'L'],
    });
    if (!picture) throw new Error('missing avatar image');
    act(() => picture.dispatchEvent(new Event('error')));
    assert({
      given: 'an assignee photo that fails to load',
      should: 'fall back to that assignee’s initial',
      actual: Array.from(faces?.querySelectorAll('[aria-hidden="true"]') ?? [], (face) => face.textContent),
      expected: ['A', 'L'],
    });
  });

  test('editing a top-level assignee and a nested task description without opening either task', async () => {
    const { web, container } = await open('u-1', routes({
      'GET /api/drives/d1/assignees': () => Response.json({ assignees: [{ type: 'user', id: 'u-ada', name: 'Ada' }] }),
      'PATCH /api/pages/l1/tasks/p': () => Response.json(taskItem('p')),
      'GET /api/pages/page-a': () => Response.json({ id: 'page-a', content: '' }),
      'GET /api/pages/page-a/permissions/check': () => Response.json({ canEdit: true }),
      'PATCH /api/pages/page-a': () => Response.json({ id: 'page-a' }),
    }));
    const parentRow = container.querySelector('li[data-task="p"]');
    const assignee = [...(parentRow?.querySelectorAll('button') ?? [])].find((button) => button.textContent === 'Unassigned');
    if (!assignee) throw new Error('no inline assignee control');
    click(assignee);
    const assign = () => document.querySelector<HTMLButtonElement>('button[aria-label="Assign Ada"]');
    await settle(() => { if (!assign()) throw new Error('assignee is not available'); });
    click(assign() as HTMLButtonElement);
    await settle(() => { if (web.writes().length !== 1) throw new Error('assignment was not saved'); });
    press(document.querySelector('[role="dialog"][aria-label="Assignees"]') as HTMLElement, 'Escape');
    await settle(() => { if (document.activeElement !== assignee) throw new Error('focus has not returned to the task row'); });

    click(container.querySelector('[aria-label="Toggle Plan launch"]') as HTMLButtonElement);
    const nestedRow = container.querySelector('li[data-task="a"]');
    const details = nestedRow?.querySelector<HTMLButtonElement>('[aria-label="Edit title and description"]');
    if (!details) throw new Error('no nested task editor');
    click(details);
    const editor = () => document.querySelector<HTMLElement & { editor?: Editor }>('[aria-label="Description"][contenteditable="true"]');
    await settle(() => { if (!editor()?.editor) throw new Error('description is not editable'); });
    act(() => {
      editor()?.editor?.commands.setContent('<p>Use the final brief.</p>', { emitUpdate: true });
      editor()?.dispatchEvent(new FocusEvent('blur'));
    });
    await settle(() => { if (web.writes().length !== 2) throw new Error('description was not saved'); });

    assert({
      given: 'an open task board with a top-level task and an expanded subtask',
      should: 'save board edits to the parent task and the nested description through their own routes',
      actual: web.writes().map(({ url, body }) => ({ url, body })),
      expected: [
        { url: '/api/pages/l1/tasks/p', body: { assigneeIds: [{ type: 'user', id: 'u-ada' }] } },
        { url: '/api/pages/page-a', body: { content: '<p>Use the final brief.</p>' } },
      ],
    });
  });

  test('a board card can edit priority, due date, and title in place', async () => {
    let fields: Partial<TaskItemResponse> = { title: 'Book venue' };
    const item = () => taskItem('z', fields);
    const { web, container } = await open('u-1', routes({
      [L1]: () => Response.json(taskListResponse([item()])),
      'GET /api/pages/page-z': () => Response.json({ id: 'page-z', content: '' }),
      'GET /api/pages/page-z/permissions/check': () => Response.json({ canEdit: true }),
      'PATCH /api/pages/l1/tasks/z': ({ body }) => {
        fields = { ...fields, ...(body as Partial<TaskItemResponse>) };
        return Response.json(item());
      },
    }));
    click(radio(container, 'Board') as HTMLButtonElement);
    const card = container.querySelector('article[aria-label="Book venue"]');
    press(card?.querySelector('button[aria-label="Priority: Medium"]') as HTMLButtonElement, 'Enter');
    const high = [...document.querySelectorAll<HTMLElement>('[role="menuitemradio"]')].find((option) => option.textContent === 'High');
    if (!high) throw new Error('priority choices did not open');
    click(high);
    await settle(() => { if (web.writes().length < 1) throw new Error('priority was not saved'); });

    click(card?.querySelector('button[aria-label="Set due date"]') as HTMLButtonElement);
    const day = document.querySelector<HTMLButtonElement>('[role="dialog"][aria-label="Due date"] button[data-day="2025-03-14"]');
    if (!day) throw new Error('due date calendar did not open');
    click(day);
    await settle(() => { if (web.writes().length < 2) throw new Error('due date was not saved'); });

    click(card?.querySelector('button[aria-label="Edit title and description"]') as HTMLButtonElement);
    const dialog = document.querySelector('[role="dialog"][aria-label="Details for Book venue"]');
    const title = dialog?.querySelector<HTMLInputElement>('form input');
    if (!title) throw new Error('title editor did not open');
    typeInto(title, 'Book auditorium');
    click(dialog?.querySelector('button[type="submit"]') as HTMLButtonElement);
    await settle(() => { if (!container.querySelector('article[aria-label="Book auditorium"]')) throw new Error('title was not saved'); });

    assert({
      given: 'a top-level card in the Board view',
      should: 'save priority, due date, and title edits to the task without navigation',
      actual: web.writes().map(({ body }) => body),
      expected: [{ priority: 'high' }, { dueDate: new Date(2025, 2, 14).toISOString() }, { title: 'Book auditorium' }],
    });
  });

  test('editing and removing a linked card uses the correct list', async () => {
    let placed = true;
    let status = 'ready_for_review';
    const sourceStatuses = [
      statusConfig('ready_for_review', 'todo', 0, { name: 'Ready for review' }),
      statusConfig('approved', 'done', 1, { name: 'Approved' }),
    ];
    const linkedTask = () => taskItem('linked', {
      title: 'Approve release copy',
      status,
      homeList: { pageId: 'home', title: 'Marketing', driveId: 'd2', canEdit: true, statuses: sourceStatuses },
    });
    const { web, container } = await open('u-1', routes({
      [L1]: () => Response.json(taskListResponse(placed ? [linkedTask()] : [])),
      'PATCH /api/pages/home/tasks/linked': ({ body }) => {
        status = (body as { status: string }).status;
        return Response.json(linkedTask());
      },
      'DELETE /api/tasks/linked/relationships': () => {
        placed = false;
        return Response.json({ ok: true });
      },
    }));
    click(radio(container, 'Board') as HTMLButtonElement);
    const section = container.querySelector('[aria-label="Linked tasks"]');
    const card = section?.querySelector('article');
    const statusControl = card?.querySelector<HTMLButtonElement>('button[aria-label="Status: Ready for review"]');
    if (!statusControl) throw new Error('missing home-list status control');
    press(statusControl, 'Enter');
    const approved = [...document.querySelectorAll<HTMLElement>('[role="menuitemradio"]')].find((item) => item.textContent === 'Approved');
    if (!approved) throw new Error('missing home-list status choice');
    click(approved);
    await settle(() => {
      if (!card?.querySelector('[aria-label="Status: Approved"]')) throw new Error('status did not update');
    });

    const links = card?.querySelector<HTMLButtonElement>('button[aria-label="Linked task: Approve release copy"]');
    if (!links?.querySelector('svg') || links.textContent !== '') throw new Error('missing linked icon');
    click(links);
    const dialog = document.querySelector('[role="dialog"][aria-label="Link task: Approve release copy"]');
    const remove = [...(dialog?.querySelectorAll('button') ?? [])].find((item) => item.textContent === 'Remove from this list');
    if (!remove) throw new Error('missing remove placement control');
    click(remove);
    await settle(() => {
      if (container.querySelector('[aria-label="Linked tasks"]')) throw new Error('placement is still visible');
    });
    assert({
      given: 'a linked card on another board with a different status vocabulary',
      should: 'write status to its home list and remove only the destination placement',
      actual: web.writes(),
      expected: [
        { method: 'PATCH', url: '/api/pages/home/tasks/linked', csrf: 'tok-1', body: { status: 'approved' } },
        { method: 'DELETE', url: '/api/tasks/linked/relationships', csrf: 'tok-1', body: { kind: 'placement', listPageId: 'l1' } },
      ],
    });
  });

  test('opening the task picker directly, then adding a placement and a prerequisite', async () => {
    let blocked = false;
    let placed = false;
    const { web, container } = await open('u-1', routes({
      [DRIVE]: () => Response.json({ mode: 'ls', pages: [
        { id: 'l1', title: 'Launch', type: 'TASK_LIST', isTaskLinked: false },
        { id: 'marketing', title: 'Marketing', type: 'TASK_LIST', isTaskLinked: false },
        { id: 'planning', title: 'Planning', type: 'TASK_LIST', isTaskLinked: false },
      ] }),
      [L1]: () => Response.json(taskListResponse([taskItem('z', {
        title: 'Publish release',
        otherPlacements: placed ? [{ pageId: 'marketing', driveId: 'd1', title: 'Marketing' }] : [],
        blockers: blocked ? [{ taskId: 'approval', pageId: 'page-approval', driveId: 'd1', listPageId: 'marketing', title: 'Approve copy', complete: false }] : [],
      }), taskItem('nearby', { title: 'Review release notes' })])),
      'GET /api/pages/marketing/tasks?limit=200&offset=0': () => Response.json(taskListResponse([taskItem('approval', { title: 'Approve copy' })])),
      'POST /api/tasks/z/relationships': ({ body }) => {
        if ((body as { kind: string }).kind === 'dependency') blocked = true;
        else placed = true;
        return Response.json({ ok: true });
      },
    }));
    const row = container.querySelector('li[data-task="z"]');
    const links = row?.querySelector<HTMLButtonElement>('button[aria-label="Link task: Publish release"]');
    if (!links?.querySelector('svg') || links.textContent !== '') throw new Error('missing link icon');
    click(links);
    const dialog = document.querySelector('[role="dialog"][aria-label="Link task: Publish release"]');
    if (!dialog?.querySelector('select[aria-label="Prerequisite"] option[value="nearby"]')) {
      throw new Error('the task picker did not open with tasks from the current list');
    }
    const choose = (label: string, value: string) => {
      const field = dialog?.querySelector<HTMLSelectElement>(`select[aria-label="${label}"]`);
      if (!field || ![...field.options].some((option) => option.value === value)) throw new Error(`missing ${label} choice`);
      act(() => {
        field.value = value;
        field.dispatchEvent(new Event('change', { bubbles: true }));
      });
    };
    choose('Relationship', 'placement');
    choose('Task list', 'marketing');
    click(dialog?.querySelector('button[type="submit"]') as HTMLButtonElement);
    await settle(() => {
      if (dialog?.querySelector('[role="status"]')?.textContent !== 'Added.') throw new Error('placement was not saved');
    });
    if (!row?.querySelector('button[aria-label="Linked task: Publish release"] [data-linked]')) throw new Error('placement is not marked');
    assert({
      given: 'a newly linked list in the home task’s popover',
      should: 'show a link to its destination, exclude it from the add picker, and keep removal in the destination',
      actual: {
        destination: dialog?.querySelector('ul[aria-label="Linked lists"] a')?.getAttribute('href'),
        alreadyLinkedChoice: dialog?.querySelector('select[aria-label="Task list"] option[value="marketing"]') !== null,
        unlinkedChoice: dialog?.querySelector('select[aria-label="Task list"] option[value="planning"]') !== null,
        removeControl: Array.from(dialog?.querySelectorAll('button') ?? []).some((item) => item.textContent === 'Remove from this list'),
      },
      expected: { destination: '/d1/tasks/marketing', alreadyLinkedChoice: false, unlinkedChoice: true, removeControl: false },
    });
    choose('Relationship', 'dependency');
    choose('Task list', 'marketing');
    await settle(() => {
      if (!dialog?.querySelector('option[value="approval"]')) throw new Error('prerequisite did not load');
    });
    choose('Prerequisite', 'approval');
    click(dialog?.querySelector('button[type="submit"]') as HTMLButtonElement);
    await settle(() => { if (!row?.querySelector('[data-blocked]')) throw new Error('blocker is not visible'); });
    const completion = row?.querySelector<HTMLButtonElement>('[aria-label="Complete Publish release"]');
    assert({
      given: 'another list chosen for the task, then an incomplete prerequisite chosen from that list',
      should: 'save the placement and dependency and keep completion available',
      actual: { completionDisabled: completion?.disabled, writes: web.writes() },
      expected: {
        completionDisabled: false,
        writes: [
          { method: 'POST', url: '/api/tasks/z/relationships', csrf: 'tok-1', body: { kind: 'placement', listPageId: 'marketing' } },
          { method: 'POST', url: '/api/tasks/z/relationships', csrf: 'tok-1', body: { kind: 'dependency', prerequisiteId: 'approval' } },
        ],
      },
    });
  });

  test('a placement added elsewhere before the picker saves', async () => {
    let linkedElsewhere = false;
    const { container } = await open('u-1', routes({
      [DRIVE]: () => Response.json({ mode: 'ls', pages: [
        { id: 'l1', title: 'Launch', type: 'TASK_LIST', isTaskLinked: false },
        { id: 'marketing', title: 'Marketing', type: 'TASK_LIST', isTaskLinked: false },
      ] }),
      [L1]: () => Response.json(taskListResponse([taskItem('z', {
        title: 'Publish release',
        otherPlacements: linkedElsewhere ? [{ pageId: 'marketing', driveId: 'd1', title: 'Marketing' }] : [],
      })])),
      'POST /api/tasks/z/relationships': () => {
        linkedElsewhere = true;
        return Response.json({ ok: true, alreadyLinked: true });
      },
    }));
    click(container.querySelector<HTMLButtonElement>('button[aria-label="Link task: Publish release"]') as HTMLButtonElement);
    const dialog = document.querySelector('[role="dialog"][aria-label="Link task: Publish release"]');
    const select = (label: string, value: string) => {
      const field = dialog?.querySelector<HTMLSelectElement>(`select[aria-label="${label}"]`);
      if (!field) throw new Error(`missing ${label}`);
      act(() => {
        field.value = value;
        field.dispatchEvent(new Event('change', { bubbles: true }));
      });
    };
    select('Relationship', 'placement');
    select('Task list', 'marketing');
    click(dialog?.querySelector('button[type="submit"]') as HTMLButtonElement);
    await settle(() => {
      if (dialog?.querySelector('[role="status"]')?.textContent !== 'Already linked.') throw new Error('the duplicate was reported as a fresh placement');
    });
  });

  test('read-only Tree rows and Board cards open visible links without write controls', async () => {
    const web = fakeWeb(routes({
      [L1]: () => Response.json(taskListResponse([
        taskItem('z', {
          title: 'Publish release',
          otherPlacements: [{ pageId: 'marketing', driveId: 'd2', title: 'Marketing' }],
        }),
        taskItem('other', { title: 'Unlinked task' }),
      ])),
      'GET /api/pages/l1/permissions/check': () => Response.json({ canView: true, canEdit: false }),
    }));
    const container = mount(
      <ImagoSWRProvider client={web.client}>
        <TaskListView driveId="d1" pageId="l1" viewerId="reader" clock={clock} live={false} />
      </ImagoSWRProvider>,
    );
    for (const view of ['Tree', 'Board']) {
      await settle(() => {
        if (!radio(container, view)) throw new Error('missing view control');
      });
      click(radio(container, view) as HTMLButtonElement);
      await settle(() => {
        const row = container.querySelector('[data-task="z"]');
        const marker = row?.querySelector<HTMLButtonElement>('button[aria-label="Linked task: Publish release"]');
        if (!marker) throw new Error(`missing read-only link control in ${view}`);
      });
      const marker = container.querySelector<HTMLButtonElement>('[data-task="z"] button[aria-label="Linked task: Publish release"]');
      click(marker as HTMLButtonElement);
      const dialog = document.querySelector('[role="dialog"]');
      assert({
        given: `a read-only task with a visible linked destination in ${view}`,
        should: 'open navigation for that destination and keep mutation controls absent',
        actual: {
          destination: dialog?.querySelector('a')?.getAttribute('href'),
          name: dialog?.querySelector('a')?.textContent,
          mutationControls: dialog?.querySelectorAll('button, select, form').length,
          unlinkedControl: container.querySelector('[data-task="other"] button[aria-haspopup="dialog"]'),
        },
        expected: { destination: '/d2/tasks/marketing', name: 'Marketing', mutationControls: 0, unlinkedControl: null },
      });
      press(dialog?.querySelector('a') as HTMLElement, 'Escape');
    }
    assert({
      given: 'both read-only navigation popovers',
      should: 'make no task writes',
      actual: web.writes(),
      expected: [],
    });
  });

  test('the view choice persists per viewer', async () => {
    const first = await open('u-1');
    click(radio(first.container, 'Board') as HTMLButtonElement);
    const afterChoice = {
      view: checked(first.container),
      stored: localStorage.getItem('imago:task-view:u-1'),
      tree: first.container.querySelector('ul[aria-label="Launch tasks"]') !== null,
    };
    unmountAll();

    // A new visit: a fresh store, as after a reload, reading the same browser.
    setUiState(createInitialState());
    const again = await open('u-1');
    const returning = checked(again.container);
    unmountAll();

    setUiState(createInitialState());
    const other = await open('u-2');
    assert({
      given: 'u-1 choosing Board, then returning; then u-2 on the same browser',
      should: 'save it under u-1, restore it for u-1 and leave u-2 on Tree',
      actual: { afterChoice, returning, other: checked(other.container) },
      expected: {
        afterChoice: { view: 'Board', stored: 'board', tree: false },
        returning: 'Board',
        other: 'Tree',
      },
    });
  });

  describe('Focus', () => {
    /** l1: parent p (open a, d done today), loose open z, loose y done yesterday. */
    const focusRoutes = (served: { extra: ReturnType<typeof taskItem>[] }): Record<string, FakeRoute> => ({
      ...routes(),
      [L1]: () =>
        Response.json(
          taskListResponse([
            taskItem('p', { title: 'Plan launch', subTaskCount: 2, subTaskCompletedCount: 1, position: 0 }),
            taskItem('z', { title: 'Book venue', position: 1 }),
            taskItem('y', { title: 'Old chore', position: 2, status: 'completed', completedAt: yesterday }),
            ...served.extra,
          ]),
        ),
      [PAGE_P]: () =>
        Response.json(
          taskListResponse([
            taskItem('a', { title: 'Draft copy', position: 0 }),
            taskItem('d', { title: 'Pick date', position: 1, status: 'completed', completedAt: todayAt(9) }),
          ]),
        ),
    });

    const groups = (container: HTMLElement) =>
      [...container.querySelectorAll('section:not([aria-label="List description"])')].map((section) => [
        section.getAttribute('aria-label'),
        [...section.querySelectorAll('li[data-task]')].map((row) => row.getAttribute('data-task')),
      ]);

    const toFocus = async (table: Record<string, FakeRoute>) => {
      const opened = await open('u-1', table);
      click(radio(opened.container, 'Focus') as HTMLButtonElement);
      return opened;
    };

    test('open leaves by parent, plus done today', async () => {
      const { container } = await toFocus(focusRoutes({ extra: [] }));
      await settle(() => {
        if (container.querySelectorAll('section').length < 3) throw new Error('no focus');
      });
      assert({
        given: 'Focus chosen on a list loaded from the server, read on the injected clock’s day',
        should: 'list the open leaves under their parent and the list, and only today’s completions as Done today',
        actual: { view: checked(container), groups: groups(container) },
        expected: {
          view: 'Focus',
          groups: [
            ['Plan launch', ['a']],
            ['Launch', ['z']],
            ['Done today', ['d']],
          ],
        },
      });
    });

    test('ticking a leaf', async () => {
      let status = 'pending';
      const table = focusRoutes({ extra: [] });
      const { web, container } = await toFocus({
        ...table,
        [L1]: () =>
          Response.json(
            taskListResponse([
              taskItem('p', { title: 'Plan launch', subTaskCount: 2, subTaskCompletedCount: 1, position: 0 }),
              taskItem('z', {
                title: 'Book venue',
                position: 1,
                status,
                completedAt: status === 'completed' ? todayAt(12) : null,
              }),
            ]),
          ),
        'PATCH /api/pages/l1/tasks/z': ({ body }) => {
          status = (body as { status: string }).status;
          return Response.json(taskItem('z', { status }));
        },
      });
      await settle(() => {
        if (!container.querySelector('[aria-label="Complete Book venue"]')) throw new Error('no row');
      });
      click(container.querySelector('[aria-label="Complete Book venue"]') as HTMLButtonElement);
      await settle(() => {
        if (web.writes().length === 0) throw new Error('not sent');
        if (!container.querySelector('section[aria-label="Done today"] li[data-task="z"]')) throw new Error('not done');
      });
      assert({
        given: 'an open leaf ticked in Focus',
        should: 'PATCH it done with the CSRF token and move it from its group to Done today',
        actual: { writes: web.writes(), groups: groups(container) },
        expected: {
          writes: [{ method: 'PATCH', url: '/api/pages/l1/tasks/z', csrf: 'tok-1', body: { status: 'completed' } }],
          groups: [
            ['Plan launch', ['a']],
            ['Done today', ['d', 'z']],
          ],
        },
      });
    });

    test('capturing a task', async () => {
      const served: { extra: ReturnType<typeof taskItem>[] } = { extra: [] };
      const { web, container } = await toFocus({
        ...focusRoutes(served),
        'POST /api/pages/l1/tasks': ({ body }) => {
          const created = taskItem('n', { title: (body as { title: string }).title, position: 3 });
          served.extra = [created];
          return Response.json(created, { status: 201 });
        },
      });
      await settle(() => {
        if (!container.querySelector('[data-capture] button')) throw new Error('no capture row');
      });
      click(container.querySelector('[data-capture] button') as HTMLButtonElement);
      const field = container.querySelector<HTMLInputElement>('input[aria-label="Add task to Launch"]');
      if (field) {
        typeInto(field, 'Order banners');
        press(field, 'Enter');
      }
      await settle(() => {
        if (!container.querySelector('li[data-task="n"]')) throw new Error('not revalidated');
      });
      assert({
        given: 'a title typed into the capture row of the selected list',
        should: 'POST it to that list with the CSRF token and show it among the list’s open leaves',
        actual: { writes: web.writes(), groups: groups(container) },
        expected: {
          writes: [{ method: 'POST', url: '/api/pages/l1/tasks', csrf: 'tok-1', body: { title: 'Order banners' } }],
          groups: [
            ['Plan launch', ['a']],
            ['Launch', ['z', 'n']],
            ['Done today', ['d']],
          ],
        },
      });
    });

    test('a refused capture', async () => {
      const { container } = await toFocus({
        ...focusRoutes({ extra: [] }),
        'POST /api/pages/l1/tasks': () => Response.json({ error: 'Insufficient permissions' }, { status: 403 }),
      });
      await settle(() => {
        if (!container.querySelector('[data-capture] button')) throw new Error('no capture row');
      });
      click(container.querySelector('[data-capture] button') as HTMLButtonElement);
      const field = container.querySelector<HTMLInputElement>('input[aria-label="Add task to Launch"]');
      if (field) {
        typeInto(field, 'Order banners');
        press(field, 'Enter');
      }
      await settle(() => {
        if (!container.querySelector('[data-capture] [role="status"]')) throw new Error('no notice');
      });
      assert({
        given: 'a capture the server refuses',
        should: 'say why under the capture row and keep the leaves as the server has them',
        actual: {
          notice: container.querySelector('[data-capture] [role="status"]')?.textContent,
          groups: groups(container),
        },
        expected: {
          notice: 'Insufficient permissions',
          groups: [
            ['Plan launch', ['a']],
            ['Launch', ['z']],
            ['Done today', ['d']],
          ],
        },
      });
    });
  });

  const mountList = (table: Record<string, FakeRoute>, pageId = 'l1') => {
    const web = fakeWeb(table);
    const container = mount(
      <ImagoSWRProvider client={web.client}>
        <TaskListView driveId="d1" pageId={pageId} viewerId="u-1" live={false} />
      </ImagoSWRProvider>,
    );
    return { web, container };
  };

  const notFound = (container: HTMLElement) => {
    const object = container.querySelector('[data-not-found]');
    return {
      title: object?.querySelector('h2')?.textContent,
      link: object?.querySelector('a')?.getAttribute('href'),
      label: object?.querySelector('a')?.textContent,
    };
  };

  test('a list the server refuses', async () => {
    const { container } = mountList({
      ...routes(),
      [L1]: () => Response.json({ error: 'Forbidden' }, { status: 403 }),
    });
    await settle(() => {
      if (!container.querySelector('[data-not-found]')) throw new Error('no not-found');
    });
    assert({
      given: 'a list id the server answers 403 for',
      should: 'draw the not-found object with a way back to the drive’s task lists',
      actual: notFound(container),
      expected: { title: 'Task list not found', link: '/d1/tasks', label: 'Back to Tasks' },
    });
  });

  test('an id that is not one of the drive’s lists', async () => {
    const { container } = mountList(
      { ...routes(), 'GET /api/pages/nope/tasks?limit=200&offset=0': () => Response.json(taskListResponse([])) },
      'nope',
    );
    await settle(() => {
      if (!container.querySelector('[data-not-found]')) throw new Error('no not-found');
    });
    assert({
      given: 'a page id the drive does not list as a task list',
      should: 'draw the not-found object, not an empty list',
      actual: notFound(container).title,
      expected: 'Task list not found',
    });
  });

  test('a list that will not load, then loads', async () => {
    let calls = 0;
    const table = routes();
    const { web, container } = mountList({
      ...table,
      [L1]: (request) => {
        calls += 1;
        return calls === 1 ? Response.json({ error: 'pg: timeout at db-7' }, { status: 503 }) : table[L1](request);
      },
    });
    await settle(() => {
      if (!container.querySelector('[role="alert"] button')) throw new Error('no retry');
    });
    const alert = container.querySelector('[role="alert"]');
    const failed = {
      title: alert?.querySelector('h2')?.textContent,
      leaks: alert?.textContent?.includes('db-7') ?? true,
    };
    act(() => {
      alert?.querySelector<HTMLButtonElement>('button')?.click();
    });
    await settle(() => {
      if (container.querySelector('ul')?.getAttribute('aria-label') !== 'Launch tasks') throw new Error('not reloaded');
    });
    assert({
      given: 'a 503 with server text, then Try again',
      should: 'draw the retryable error without that text, then the list SWR loads on retry',
      actual: { failed, asked: web.count(L1) >= 2, alert: container.querySelector('[role="alert"]') === null },
      expected: { failed: { title: 'Could not load this task list', leaks: false }, asked: true, alert: true },
    });
  });
});
