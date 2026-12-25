import type { Page } from '@playwright/test';
import { factories } from '@pagespace/db/test/factories';
import { provisionHomeDriveIfNeeded } from '@pagespace/lib/onboarding/home-drive';
import { test, expect } from '../fixtures/auth.fixture';
import { addressIs, hydrated, imagoAccountPath, imagoAllDrivesPath, imagoPath } from '../fixtures/imago.fixture';
import { getSeedState } from '../fixtures/seed-state';

/**
 * # One drive choice, kept everywhere
 *
 * All drives, or one drive: the viewer chooses it with the chip or the drive tile, and nothing
 * else in the app changes it. The places that show one drive at a time pick theirs in the head.
 */

let home: string;
let alpha: { id: string; name: string };
let beta: { id: string; name: string };
let alphaPage: string;
let betaPage: string;

const list = (page: Page) => page.locator('[data-slot="list"]');
const rail = (page: Page) => page.getByRole('navigation', { name: 'Sections' });
const chip = (page: Page, choice: string) => list(page).getByRole('button', { name: `Showing ${choice}`, exact: true });
const choosing = (path: string, drive: string) => `${path}?scope=drive%3A${drive}`;

test.beforeAll(async () => {
  const { userId } = getSeedState();
  home = (await provisionHomeDriveIfNeeded(userId)).driveId;
  // A retry gets drives of its own names, or it would find the first try's.
  const mark = Date.now().toString(36);
  alpha = await factories.createDrive(userId, { name: `Alpha ${mark}` });
  beta = await factories.createDrive(userId, { name: `Beta ${mark}` });
  alphaPage = (await factories.createPage(alpha.id, { type: 'DOCUMENT', title: `Alpha plan ${mark}`, isPrivate: false })).id;
  await factories.createPage(alpha.id, { type: 'TASK_LIST', title: `Alpha tasks ${mark}`, isPrivate: false });
  betaPage = (await factories.createPage(beta.id, { type: 'DOCUMENT', title: `Beta plan ${mark}`, isPrivate: false })).id;
});

test('Pages in All drives is one tree: drives open in place, and one search covers them all', async ({ page }) => {
  await page.goto(imagoAllDrivesPath(home, 'files'));
  await hydrated(page);
  const trees: string[] = [];
  page.on('request', (request) => {
    const drive = /\/api\/drives\/([^/]+)\/pages/.exec(new URL(request.url()).pathname)?.[1];
    if (drive !== undefined) trees.push(drive);
  });
  await list(page).getByRole('button', { name: alpha.name, exact: true }).click();
  await list(page).getByRole('link', { name: /^Alpha plan/ }).click();
  await page.waitForURL(addressIs(imagoAllDrivesPath(alpha.id, `files/${alphaPage}`)));
  await expect(chip(page, 'all drives')).toBeVisible();
  expect(trees, 'an unopened drive’s tree is not asked for').not.toContain(beta.id);

  await list(page).getByRole('button', { name: beta.name, exact: true }).click();
  await expect(list(page).getByRole('link', { name: /^Beta plan/ })).toBeVisible();
  await expect(list(page).getByRole('link', { name: /^Alpha plan/ }).first()).toBeVisible();

  await list(page).getByRole('textbox', { name: 'Search pages' }).fill(beta.name.replace('Beta', 'Beta plan'));
  const found = list(page).getByRole('group', { name: 'Found' });
  await found.getByRole('link', { name: /^Beta plan/ }).click();
  await page.waitForURL(addressIs(imagoAllDrivesPath(beta.id, `files/${betaPage}`)));
});

test('the choice survives the account, notifications and every one-drive place', async ({ page }) => {
  await page.goto(imagoPath(alpha.id, 'files'));
  await hydrated(page);
  await expect(chip(page, alpha.name)).toBeVisible();
  await rail(page).locator('summary[aria-label="Account menu"]').click();
  await page.getByRole('list', { name: 'Account' }).getByRole('link', { name: 'Personalization' }).click();
  await expect(page).toHaveURL((url) => url.pathname.startsWith(imagoAccountPath()) && url.searchParams.get('scope') === `drive:${alpha.id}`);
  await rail(page).getByLabel('Pages', { exact: true }).click();
  await page.waitForURL(addressIs(imagoPath(alpha.id, 'files')));

  // One press each way between a drive and All drives.
  await chip(page, alpha.name).click();
  await page.waitForURL(addressIs(imagoAllDrivesPath(home, 'files')));
  await rail(page).getByLabel('Drive settings', { exact: true }).click();
  await page.waitForURL(addressIs(imagoAllDrivesPath(home, 'settings')));
  await list(page).getByRole('button', { name: /^Drive: / }).click();
  await page.getByRole('menuitemradio', { name: beta.name, exact: true }).click();
  await page.waitForURL(addressIs(imagoAllDrivesPath(beta.id, 'settings')));
  await expect(list(page).getByRole('button', { name: `Drive: ${beta.name}`, exact: true })).toBeVisible();
  await rail(page).getByLabel('Pages', { exact: true }).click();
  await page.waitForURL(addressIs(imagoAllDrivesPath(home, 'files')));
  await chip(page, 'all drives').click();
  await page.waitForURL(addressIs(imagoPath(alpha.id, 'files')));
  await page.goBack();
  await page.waitForURL(addressIs(imagoAllDrivesPath(home, 'files')));
});

test('opening another drive’s page from the search keeps the drive chosen', async ({ page }) => {
  await page.goto(imagoPath(alpha.id, 'files'));
  await hydrated(page);
  await page.keyboard.press('ControlOrMeta+k');
  const search = page.getByRole('dialog', { name: 'Search' });
  await expect(search.getByRole('radio', { name: alpha.name, exact: true })).toBeChecked();
  await search.getByRole('radio', { name: 'All drives', exact: true }).click();
  await search.getByRole('combobox').fill(beta.name.replace('Beta', 'Beta plan'));
  await search.getByRole('option', { name: /^Beta plan/ }).click();
  await page.waitForURL(addressIs(choosing(imagoPath(beta.id, `files/${betaPage}`), alpha.id)));
  await expect(chip(page, alpha.name)).toBeVisible();
  await expect(list(page).getByRole('link', { name: /^Alpha plan/ }).first()).toBeVisible();
});

for (const width of [390, 1280]) {
  // The pictures are attached to the CI report, for people to look at.
  test(`how it looks at ${width}px`, async ({ page }, testInfo) => {
    test.slow();
    await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
    const open = async (section: string) => {
      await page.goto(imagoAllDrivesPath(home, section));
      await hydrated(page);
    };
    const shot = async (name: string) => {
      // Past the slides and the lists' first load.
      await page.waitForTimeout(1000);
      await testInfo.attach(`${width} ${name}`, { body: await page.screenshot(), contentType: 'image/png' });
    };

    await open('files');
    await expect(chip(page, 'all drives')).toBeVisible();
    await list(page).getByRole('button', { name: alpha.name, exact: true }).click();
    // In the drive's own tree: the page is in Recents too once an earlier test has opened it.
    await expect(list(page).getByRole('group', { name: alpha.name, exact: true }).getByRole('link', { name: /^Alpha plan/ })).toBeVisible();
    await shot('Pages, a drive open');
    await list(page).getByRole('button', { name: 'Choose a drive', exact: true }).click();
    await expect(page.getByRole('dialog').getByText(beta.name).first()).toBeVisible();
    await shot('the list of drives');

    await open('tasks');
    await list(page).getByRole('button', { name: alpha.name, exact: true }).click();
    await expect(list(page).getByRole('link', { name: /Alpha tasks/ }).first()).toBeVisible();
    await shot('Tasks, a drive open');

    await open('settings');
    await list(page).getByRole('button', { name: /^Drive: / }).click();
    await expect(page.getByRole('menuitemradio', { name: beta.name, exact: true })).toBeVisible();
    await shot('Drive settings, its picker');

    await open('');
    await shot('Chat');
  });
}
