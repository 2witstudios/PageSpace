import { expect, test, type Page } from '@playwright/test';
import { db } from '@pagespace/db/db';
import { calendarEvents } from '@pagespace/db/schema/calendar';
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
const userIds: string[] = [];
test.afterEach(() => deleteUsers(userIds.splice(0)));

/** Someone whose Home drive has the long all-day event on `day`. */
const personWithEvent = async (day: string): Promise<ImagoUser> => {
  const user = await imagoUser('Calendar reader');
  userIds.push(user.id);
  await db.insert(calendarEvents).values({
    driveId: user.homeDriveId,
    createdById: user.id,
    title: LONG_NAME,
    startAt: new Date(`${day}T00:00:00.000Z`),
    endAt: new Date(`${day}T23:59:59.000Z`),
    allDay: true,
  });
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

// The month draws the event in its first week too, so that nothing has to be scrolled to.
for (const [view, day] of [['week', '2026-12-25'], ['month', '2026-12-02']] as const) {
  test(`Imago's ${view} view keeps each day heading over its column (IMX-4.22)`, async ({ page }) => {
    const user = await personWithEvent(day);
    await signIn(page, user, imagoPath(user.homeDriveId));
    await page.goto(`${imagoPath(user.homeDriveId, 'calendar/view')}?view=${view}&date=${day}`);
    await hydrated(page);
    await expectAligned(page);
  });
}

test("classic's week view keeps each day heading over its column (IMX-4.22)", async ({ page }) => {
  // Classic has no date in its address: it opens on today.
  const user = await personWithEvent(new Date().toISOString().slice(0, 10));
  await signIn(page, user, imagoPath(user.homeDriveId));
  await page.goto(`${CLASSIC_ORIGIN}/dashboard/${user.homeDriveId}/calendar`);
  await page.getByRole('button', { name: 'Week view', exact: true }).click();
  await expectAligned(page);
});
