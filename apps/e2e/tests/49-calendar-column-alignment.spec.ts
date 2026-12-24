import { expect, test, type Page } from '@playwright/test';
import { db } from '@pagespace/db/db';
import { eq } from '@pagespace/db/operators';
import { calendarEvents } from '@pagespace/db/schema/calendar';
import { taskItems } from '@pagespace/db/schema/tasks';
import { dismissSwitchNotice } from '@pagespace/lib/onboarding/switch-notice';
import { deleteUsers, hydrated, imagoPath, imagoUser, signIn, type ImagoUser } from '../fixtures/imago.fixture';
import { CLASSIC_ORIGIN } from '../support/origins';

/**
 * The calendar's day headings stand over their day columns (IMX-4.22), with an all-day event whose
 * name is wider than a day and with a scrollbar taking width from the grid. Only a browser lays
 * this out, so it is checked here and not in a unit test.
 */

test.use({
  storageState: { cookies: [], origins: [] },
  // All-day events are matched to days in the browser's own time zone.
  timezoneId: 'UTC',
  // Short, so that the month scrolls as the week always does.
  viewport: { width: 1280, height: 480 },
  // The headless Chromium default hides scrollbars, even with an explicit CSS width.
  launchOptions: { ignoreDefaultArgs: ['--hide-scrollbars'] },
});
test.setTimeout(90_000);

const LONG_NAME = 'Christmas Day with everybody at the lake house until the last train home';
const TIMED_NAME = 'Early train';
const userIds: string[] = [];
test.afterEach(() => deleteUsers(userIds.splice(0)));

/**
 * Someone whose Home drive has the long all-day event on `day`, and a timed one that morning.
 *
 * Nothing else is on their calendar: a Home drive's starter tasks fall due from today on, so near
 * `day` they would make its heading taller. The welcome card is dismissed for its height too.
 * Together they left a focused event less room below the headings than it is tall.
 */
const personWithEvent = async (day: string): Promise<ImagoUser> => {
  const user = await imagoUser('Calendar reader');
  userIds.push(user.id);
  await db.delete(taskItems).where(eq(taskItems.userId, user.id));
  await dismissSwitchNotice(user.id);
  const owned = { driveId: user.homeDriveId, createdById: user.id };
  await db.insert(calendarEvents).values([
    { ...owned, title: LONG_NAME, startAt: new Date(`${day}T00:00:00.000Z`), endAt: new Date(`${day}T23:59:59.000Z`), allDay: true },
    { ...owned, title: TIMED_NAME, startAt: new Date(`${day}T06:00:00.000Z`), endAt: new Date(`${day}T07:00:00.000Z`) },
  ]);
  return user;
};

const measure = (page: Page) =>
  page.locator('[data-calendar-scroller]').evaluate((scroller: HTMLElement) => {
    const edges = (selector: string) =>
      Array.from(scroller.parentElement!.querySelectorAll(selector)).slice(0, 7).map((element) => {
        const { left, right } = element.getBoundingClientRect();
        return [left, right];
      });
    return {
      scrollbar: scroller.offsetWidth - scroller.clientWidth,
      headings: edges('[data-calendar-heading]'),
      columns: edges('[data-calendar-column]'),
    };
  });

const expectAligned = async (page: Page): Promise<void> => {
  await expect(page.getByRole('button', { name: LONG_NAME })).toBeVisible();
  const { scrollbar, headings, columns } = await measure(page);
  expect(scrollbar, 'the grid has a scrollbar that takes width').toBeGreaterThan(0);
  expect(headings).toHaveLength(7);
  expect(columns).toHaveLength(7);
  const offsets = headings.flatMap((edges, day) => edges.map((edge, side) => Math.abs(edge - columns[day][side])));
  expect(Math.max(...offsets), 'the furthest a heading is from its column, in px').toBeLessThan(0.5);

  const heading = page.locator('[data-calendar-heading]').first();
  const top = (await heading.boundingBox())?.y;
  const scrolled = await page.locator('[data-calendar-scroller]').evaluate((scroller) => {
    scroller.scrollTop = 100;
    return scroller.scrollTop;
  });
  expect(scrolled).toBeGreaterThan(0);
  expect((await heading.boundingBox())?.y, 'the headings stay put as the grid scrolls').toBe(top);
};

/** An event scrolled behind the headings comes out from under them when it takes focus. */
const expectFocusClearOfHeadings = async (page: Page): Promise<void> => {
  const event = page.locator('[data-calendar-column]').getByRole('button', { name: TIMED_NAME });
  const below = await event.evaluate((button: HTMLElement) => {
    const scroller = button.closest('[data-calendar-scroller]')!;
    const headings = Array.from(scroller.querySelectorAll('[data-calendar-heading]'));
    const distance = () =>
      button.getBoundingClientRect().top - Math.max(...headings.map((heading) => heading.getBoundingClientRect().bottom));
    scroller.scrollTop += button.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
    const hidden = distance();
    button.focus();
    const focused = distance();
    const room = scroller.getBoundingClientRect().bottom - (button.getBoundingClientRect().top - focused);
    return { hidden, focused, spare: room - button.offsetHeight };
  });
  expect(below.spare, 'the whole event fits under the headings').toBeGreaterThanOrEqual(0);
  expect(below.hidden, 'the event starts behind the headings').toBeLessThan(0);
  expect(below.focused, 'the focused event is below the headings').toBeGreaterThanOrEqual(0);
};

// The month draws the event in its first week too, so that nothing has to be scrolled to.
for (const [view, day] of [['week', '2026-12-25'], ['month', '2026-12-02']] as const) {
  test(`Imago's ${view} view keeps each day heading over its column (IMX-4.22)`, async ({ page }) => {
    const user = await personWithEvent(day);
    await signIn(page, user, imagoPath(user.homeDriveId));
    await page.goto(`${imagoPath(user.homeDriveId, 'calendar/view')}?view=${view}&date=${day}`);
    await hydrated(page);
    await expectAligned(page);
    await expectFocusClearOfHeadings(page);

    // The event's popover opens over the headings, so its Close button takes the click.
    await page.getByRole('button', { name: LONG_NAME }).click();
    const popover = page.getByRole('dialog', { name: LONG_NAME });
    await popover.getByRole('button', { name: 'Close event' }).click();
    await expect(popover).toBeHidden();
  });
}

test("classic's week view keeps each day heading over its column (IMX-4.22)", async ({ page }) => {
  // Classic has no date in its address: it opens on today.
  const user = await personWithEvent(new Date().toISOString().slice(0, 10));
  await signIn(page, user, imagoPath(user.homeDriveId));
  await page.goto(`${CLASSIC_ORIGIN}/dashboard/${user.homeDriveId}/calendar`);
  await page.getByRole('button', { name: 'Week view', exact: true }).click();
  await expectAligned(page);
  await expectFocusClearOfHeadings(page);
});
