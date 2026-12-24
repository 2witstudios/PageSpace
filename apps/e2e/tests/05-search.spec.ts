import { test, expect } from '../fixtures/data.fixture';
import { getSeedState } from '../fixtures/seed-state';
import { hydrated, imagoPath, pathnameIs } from '../fixtures/imago.fixture';

test('searching for a page by its title finds it, and Enter opens it', async ({ page, seedPage }) => {
  const { driveId } = getSeedState();
  const { pageId, title } = await seedPage();
  await page.goto(imagoPath(driveId, 'files'));
  await hydrated(page);

  await page.keyboard.press('ControlOrMeta+k');
  const search = page.getByRole('dialog', { name: 'Search' });
  await search.getByRole('combobox').fill(title);
  await expect(search.getByRole('option').filter({ hasText: title })).toHaveAttribute('aria-selected', 'true');

  await page.keyboard.press('Enter');
  await page.waitForURL(pathnameIs(imagoPath(driveId, `files/${pageId}`)));
  await expect(search).toHaveCount(0);
});
