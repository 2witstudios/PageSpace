/**
 * The Tree view of a task list, driven through the real app: a tick shows before the server has
 * answered, a sub-task completes in place instead of opening, and an inline sub-task is created
 * under its parent. Completing a task on its own screen, and the refusal while a sub-task is open,
 * are 33-imago-tasks.spec.ts.
 */
import type { APIRequestContext, Locator, Page } from '@playwright/test';
import { test, expect } from '../fixtures/auth.fixture';
import { imagoPath } from '../fixtures/imago.fixture';
import { visit } from '../fixtures/org.fixture';

async function csrf(request: APIRequestContext): Promise<string> {
  const res = await request.get('/api/auth/csrf');
  return ((await res.json()) as { csrfToken: string }).csrfToken;
}

async function createList(request: APIRequestContext, driveId: string, title: string) {
  const token = await csrf(request);
  const res = await request.post('/api/pages', {
    headers: { 'X-CSRF-Token': token },
    data: { title, type: 'TASK_LIST', driveId, parentId: null },
  });
  expect(res.status()).toBe(201);
  return ((await res.json()) as { id: string }).id;
}

async function createTask(request: APIRequestContext, listPageId: string, title: string) {
  const token = await csrf(request);
  const res = await request.post(`/api/pages/${listPageId}/tasks`, {
    headers: { 'X-CSRF-Token': token },
    data: { title },
  });
  expect(res.status()).toBe(201);
  return (await res.json()) as { id: string; pageId: string };
}

/** Open the list on its Tree view, where a new viewer starts, and return the screen. */
const openTree = async (page: Page, driveId: string, listPageId: string): Promise<Locator> => {
  await page.setViewportSize({ width: 1600, height: 1000 });
  await visit(page, imagoPath(driveId, `files/${listPageId}`));
  const screen = page.locator('[data-slot="object"]');
  await expect(screen.getByRole('radio', { name: 'Tree', exact: true })).toHaveAttribute('aria-checked', 'true');
  return screen;
};

const rowCheckbox = (screen: Locator, title: string) => screen.getByRole('checkbox', { name: `Complete ${title}`, exact: true });
const toggle = (screen: Locator, title: string) => screen.getByRole('button', { name: `Toggle ${title}`, exact: true });
/** The level nested under a task: a list of its own, named for it, only while the task is open. */
const subtasksOf = (screen: Locator, title: string) => screen.getByRole('list', { name: title, exact: true });

test('completing a top-level task is immediate, before the server answers', async ({ page, request, driveId }) => {
  const listPageId = await createList(request, driveId, `Tree A ${Date.now()}`);
  await createTask(request, listPageId, 'Alpha');

  const screen = await openTree(page, driveId, listPageId);
  await expect(rowCheckbox(screen, 'Alpha')).toBeVisible();

  // Reads of the list while the write is pending. Imago does re-read the list once it is answered.
  let listGets = 0;
  page.on('request', (req) => {
    if (req.method() === 'GET' && new URL(req.url()).pathname === `/api/pages/${listPageId}/tasks`) listGets++;
  });

  // Hold the PATCH open. Asserting "checked" after an unhindered click only
  // proves the tick arrives quickly — it could equally be arriving from the
  // server response. Blocking the response makes "optimistic" the only
  // explanation for a checked box.
  let releasePatch: () => void = () => {};
  const patchHeld = new Promise<void>((r) => { releasePatch = r; });
  let patchSeen = false;
  await page.route(`**/api/pages/${listPageId}/tasks/*`, async (route) => {
    if (route.request().method() !== 'PATCH') return route.fallback();
    patchSeen = true;
    await patchHeld;
    await route.fallback();
  });

  const checkbox = rowCheckbox(screen, 'Alpha');
  await checkbox.click();

  // Checked while the write is still in flight — this is the whole fix.
  await expect(checkbox).toBeChecked();
  expect(patchSeen, 'the PATCH should be in flight, not yet answered').toBe(true);
  expect(listGets, 'no refetch may be issued while the write is pending').toBe(0);

  // Release, then wait for the response itself rather than a fixed delay.
  const settled = page.waitForResponse(
    (r) => r.request().method() === 'PATCH' && r.url().includes(`/tasks/`),
  );
  releasePatch();
  await settled;

  await expect(checkbox).toBeChecked();
});

test('a sub-task completes in place instead of navigating away', async ({ page, request, driveId }) => {
  const listPageId = await createList(request, driveId, `Tree B ${Date.now()}`);
  const parent = await createTask(request, listPageId, 'Parent');
  await createTask(request, parent.pageId, 'Child');

  const screen = await openTree(page, driveId, listPageId);
  const parentRow = screen.locator(`[data-task="${parent.id}"]`);

  // The parent shows its sub-task progress before anything is expanded.
  await expect(parentRow.getByRole('progressbar', { name: '0 of 1 subtasks done' })).toBeVisible();
  await expect(toggle(screen, 'Parent')).toHaveAttribute('aria-expanded', 'false');
  await expect(rowCheckbox(screen, 'Child')).toHaveCount(0);

  await toggle(screen, 'Parent').click();
  await expect(toggle(screen, 'Parent'), 'the parent must announce that it opened').toHaveAttribute('aria-expanded', 'true');
  const childBox = rowCheckbox(subtasksOf(screen, 'Parent'), 'Child');
  await expect(childBox, 'the sub-task is in the list nested under its parent').toBeVisible();

  const urlBefore = page.url();
  await childBox.click();
  await expect(childBox).toBeChecked({ timeout: 2000 });
  expect(page.url(), 'completing a sub-task must not navigate').toBe(urlBefore);

  // The parent's progress follows its child.
  await expect(parentRow.getByRole('progressbar', { name: '1 of 1 subtasks done' })).toBeVisible();

  // And the parent, previously blocked, can now be completed.
  const parentBox = rowCheckbox(screen, 'Parent');
  await parentBox.click();
  await expect(parentBox).toBeChecked({ timeout: 2000 });
});

test('an inline sub-task row creates under the task being viewed', async ({ page, request, driveId }) => {
  const listPageId = await createList(request, driveId, `Tree D ${Date.now()}`);
  const parent = await createTask(request, listPageId, 'Holder');
  await createTask(request, parent.pageId, 'Existing');

  const screen = await openTree(page, driveId, listPageId);
  await toggle(screen, 'Holder').click();
  const under = subtasksOf(screen, 'Holder');
  await expect(rowCheckbox(under, 'Existing')).toBeVisible();

  await under.getByRole('button', { name: 'Add subtask', exact: true }).last().click();
  const field = under.getByRole('textbox', { name: 'Add subtask', exact: true });
  await field.fill('Added inline');
  await field.press('Enter');

  await expect(rowCheckbox(under, 'Added inline')).toBeVisible({ timeout: 5000 });
  expect(page.url()).toContain(listPageId);

  // Visibility alone would also pass if the task had been created at the ROOT.
  // Closing Holder is what proves the parentage: a root row would stay.
  await toggle(screen, 'Holder').click();
  await expect(rowCheckbox(screen, 'Added inline')).toHaveCount(0);
  await expect(rowCheckbox(screen, 'Existing')).toHaveCount(0);
  await expect(rowCheckbox(screen, 'Holder')).toBeVisible();

  // ...and opening it again brings it back, so it really is in Holder's subtree.
  await toggle(screen, 'Holder').click();
  await expect(rowCheckbox(under, 'Added inline')).toBeVisible();
});
