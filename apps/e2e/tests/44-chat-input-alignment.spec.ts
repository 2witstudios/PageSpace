import { expect, test, type Locator, type TestInfo } from '@playwright/test';
import { factories } from '@pagespace/db/test/factories';
import { deleteUsers, freshBrowser, hydrated, imagoPath, imagoUser, signIn } from '../fixtures/imago.fixture';

const widths = [1280, 390];
const textLayout = [
  'fontFamily', 'fontSize', 'fontStyle', 'fontWeight', 'fontVariantLigatures', 'fontKerning',
  'lineHeight', 'letterSpacing', 'wordSpacing', 'tabSize', 'textAlign', 'textIndent',
  'paddingLeft', 'paddingRight', 'paddingTop', 'paddingBottom', 'borderWidth', 'boxSizing',
  'whiteSpace', 'overflowWrap', 'wordBreak', 'direction',
] as const;

test.setTimeout(90_000);
// The headless Chromium default hides scrollbars, even with an explicit CSS width.
test.use({ launchOptions: { ignoreDefaultArgs: ['--hide-scrollbars'] } });

const overlayFor = (input: Locator) => input.locator('..').locator('[data-mention-overlay]');

async function geometry(input: Locator) {
  return input.evaluate((textarea: HTMLTextAreaElement, textLayout) => {
    const overlay = textarea.parentElement!.querySelector<HTMLElement>('[data-mention-overlay]')!;
    const native = getComputedStyle(textarea);
    const mirrored = getComputedStyle(overlay);

    return {
      differences: textLayout.filter((property) => native[property] !== mirrored[property])
        .map((property) => [property, native[property], mirrored[property]]),
      fontSize: native.fontSize,
      inputBoxWidth: textarea.getBoundingClientRect().width,
      inputWidth: textarea.clientWidth,
      inputBoxHeight: textarea.getBoundingClientRect().height,
      horizontalScrollbar: textarea.offsetHeight - textarea.clientHeight,
      overlayWidth: overlay.getBoundingClientRect().width,
      overlayHeight: overlay.getBoundingClientRect().height,
      scrollbar: textarea.offsetWidth - textarea.clientWidth,
      inputScrollHeight: textarea.scrollHeight,
      overlayScrollHeight: overlay.scrollHeight,
      inputTop: textarea.scrollTop,
      overlayTop: overlay.scrollTop,
      textColor: native.color,
      selectionColor: getComputedStyle(textarea, '::selection').color,
      selectionBackground: getComputedStyle(textarea, '::selection').backgroundColor,
      contentWidthDelta: parseFloat(mirrored.width) - parseFloat(mirrored.paddingLeft) -
        parseFloat(mirrored.paddingRight) - (textarea.getBoundingClientRect().width - (textarea.offsetWidth - textarea.clientWidth) - parseFloat(native.paddingLeft) -
        parseFloat(native.paddingRight)),
    };
  }, textLayout);
}

/**
 * Compare a glyph against a plain-text measurement using the textarea's computed
 * metrics. Also click inside both halves of the displayed glyph to check the
 * actual native caret indices without relying only on a second DOM mirror.
 */
async function expectGlyph(input: Locator, index: number, tolerance: number) {
  // The phone assistant sheet can still be sliding when its textarea mounts.
  await input.click({ trial: true });
  const measured = await input.evaluate((textarea: HTMLTextAreaElement, { index, textLayout }) => {
    const overlay = textarea.parentElement!.querySelector<HTMLElement>('[data-mention-overlay]')!;
    const style = getComputedStyle(textarea);
    const reference = document.createElement('div');
    for (const property of textLayout) reference.style[property] = style[property];
    const rect = textarea.getBoundingClientRect();
    Object.assign(reference.style, {
      position: 'fixed', top: `${rect.top + textarea.clientTop}px`,
      left: `${rect.left + textarea.clientLeft}px`, width: `${rect.width - (textarea.offsetWidth - textarea.clientWidth)}px`,
      height: `${rect.height - (textarea.offsetHeight - textarea.clientHeight)}px`, overflow: 'hidden',
      visibility: 'hidden', pointerEvents: 'none',
    });
    reference.textContent = textarea.value + (textarea.value.endsWith('\n') ? '\u200B' : '');
    document.body.append(reference);
    reference.scrollTop = textarea.scrollTop;
    reference.scrollLeft = textarea.scrollLeft;
    const glyph = (element: HTMLElement) => {
      const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
      let remaining = index;
      let node = walker.nextNode();
      while (node && remaining >= (node.textContent?.length ?? 0)) {
        remaining -= node.textContent?.length ?? 0;
        node = walker.nextNode();
      }
      if (!node) throw new Error(`No glyph at ${index}`);
      const range = document.createRange();
      range.setStart(node, remaining);
      range.setEnd(node, remaining + 1);
      return range.getBoundingClientRect().toJSON() as { x: number; y: number; width: number; height: number };
    };
    try {
      return { display: glyph(overlay), native: glyph(reference) };
    } finally {
      reference.remove();
    }
  }, { index, textLayout });
  const { display, native } = measured;
  expect(Math.abs(display.x - native.x)).toBeLessThanOrEqual(tolerance);
  expect(Math.abs(display.y - native.y)).toBeLessThanOrEqual(tolerance);
  const selectionStart = () => input.evaluate((textarea: HTMLTextAreaElement) => textarea.selectionStart);
  for (const [fraction, caret] of [[0.2, index], [0.8, index + 1]]) {
    await input.page().mouse.click(display.x + display.width * fraction, display.y + display.height / 2);
    expect(await selectionStart()).toBe(caret);
  }
}

async function record(input: Locator, name: string, info: TestInfo) {
  await info.attach(`${name}-geometry`, {
    body: JSON.stringify(await geometry(input), null, 2),
    contentType: 'application/json',
  });
  await info.attach(name, { body: await input.screenshot({ caret: 'initial' }), contentType: 'image/png' });
}

async function insertPlan(input: Locator) {
  const option = input.page().getByRole('option', { name: /^\/plan,/ });
  await expect(async () => {
    await input.fill('');
    await input.pressSequentially('/plan');
    await expect(option).toHaveAttribute('aria-selected', 'true', { timeout: 1500 });
  }).toPass({ timeout: 20_000 });
  await input.press('Tab');
  await expect(input).toBeFocused();
  await expect(option).toHaveCount(0);
}

for (const width of widths) {
  test(`Imago at ${width}px keeps token geometry and native editing aligned`, async ({ browser, baseURL }, info) => {
    const user = await imagoUser('Composer alignment');
    const { context, page } = await freshBrowser(browser, baseURL!);

    try {
      const cdp = await context.newCDPSession(page);
      if (width === 390) {
        await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 });
      }
      await page.setViewportSize({ width, height: 900 });
      await signIn(page, user, imagoPath(user.homeDriveId));
      await hydrated(page);
      const scope = page.getByRole('complementary', { name: 'Imago', exact: true });

      const input = scope.getByTestId('chat-textarea');
      await expect(input).toBeEditable();
      // Exercise a consumer width utility in the same cascade layer as w-full.
      const overrideWidth = width === 1280;
      const readWidth = () => input.evaluate((el) => el.getBoundingClientRect().width);
      if (overrideWidth) {
        await input.evaluate((el) => {
          el.parentElement!.style.flex = '0 0 301px';
          el.dataset.testWidthOverride = '';
        });
      }
      // Force a layout-consuming track even on macOS. Keep the normal textarea
      // overflow policy and verify the gutter actually appears at the cap.
      await page.addStyleTag({ content: `
        @layer utilities {
          textarea[data-test-width-override] { width: 50%; }
        }
        textarea[data-testid="chat-textarea"] { scrollbar-width: auto !important; scrollbar-color: auto !important; }
        textarea[data-testid="chat-textarea"]::-webkit-scrollbar { width: 17px !important; }
      ` });
      await page.evaluate(() => document.fonts.ready.then(() => undefined));

      const overlay = overlayFor(input);
      await expect(overlay).toHaveCount(0);
      if (overrideWidth) expect(await readWidth()).toBe(150.5);
      await insertPlan(input);
      await input.pressSequentially('hello');
      await expect(input).toHaveValue('/plan hello');
      await expect(overlay).toHaveText('/plan hello');
      if (overrideWidth) expect(await readWidth()).toBe(150.5);

      const short = await geometry(input);
      expect(short.differences).toEqual([]);
      expect(short.fontSize).toBe(width === 390 ? '16px' : '15px');
      expect(short.contentWidthDelta).toBe(0);
      await expectGlyph(input, 2, 0.5);
      await input.evaluate((el: HTMLTextAreaElement) => el.setSelectionRange(0, 5));
      expect((await geometry(input)).selectionColor).toBe('rgba(0, 0, 0, 0)');
      expect((await geometry(input)).selectionBackground).not.toBe('rgba(0, 0, 0, 0)');
      await record(input, 'selected-command', info);
      if (width === 1280) {
        await page.emulateMedia({ forcedColors: 'active' });
        const forced = await geometry(input);
        expect(forced.textColor).toBe('rgba(0, 0, 0, 0)');
        expect(forced.selectionColor).toBe('rgba(0, 0, 0, 0)');
        await record(input, 'selected-command-forced-colors', info);
        await page.emulateMedia({ forcedColors: 'none' });
      }

      await input.focus();
      await input.evaluate((el: HTMLTextAreaElement) => el.setSelectionRange(el.value.length, el.value.length));
      // Soft wraps, including a URL-like word wider than the entire composer.
      const long = ` ${'wrapped words in the composer '.repeat(55)}${'x'.repeat(160)} final W`;
      await page.keyboard.insertText(long);
      await expect(input).toHaveValue(`/plan hello${long}`);
      // The overlay takes its scroll position with the text, but its size from a ResizeObserver,
      // which can run after that. Wait for all of it to settle, not for the scroll position only.
      await expect.poll(async () => {
        const g = await geometry(input);
        return {
          scrolled: g.overlayTop > 0,
          scrollbar: g.scrollbar,
          width: g.overlayWidth - (g.inputBoxWidth - g.scrollbar),
          height: g.overlayHeight - (g.inputBoxHeight - g.horizontalScrollbar),
          scrollHeight: g.overlayScrollHeight - g.inputScrollHeight,
          top: g.overlayTop - g.inputTop,
        };
      }).toEqual({ scrolled: true, scrollbar: 17, width: 0, height: 0, scrollHeight: 0, top: 0 });
      const lastIndex = '/plan hello'.length + long.length - 1;
      await expectGlyph(input, lastIndex, 1);

      await input.press('Shift+Enter');
      await expect(input).toHaveValue(`/plan hello${long}\n`);
      await expect.poll(async () => {
        const g = await geometry(input);
        return [g.overlayScrollHeight - g.inputScrollHeight, g.overlayTop - g.inputTop];
      }).toEqual([0, 0]);
      await expectGlyph(input, lastIndex, 1);
      await record(input, 'overflow-at-trailing-newline', info);

      await input.fill('Plain draft');
      await expect(overlay).toHaveCount(0);
      if (overrideWidth) expect(await readWidth()).toBe(150.5);
      const unselected = await input.evaluate((el) => getComputedStyle(el, '::selection').color);
      expect(unselected).not.toBe('rgba(0, 0, 0, 0)');

      if (width === 1280) {
        // Real Chromium composition events must flow through the native field.
        // Enter during composition must leave the draft in the native field.
        await input.evaluate((el: HTMLTextAreaElement) => el.setSelectionRange(el.value.length, el.value.length));
        await cdp.send('Input.imeSetComposition', { text: '日本', selectionStart: 2, selectionEnd: 2 });
        await expect(input).toHaveValue('Plain draft日本');
        await input.press('Enter');
        await page.keyboard.insertText('日本');
        await expect(input).toHaveValue('Plain draft日本\n');
      }

      if (width === 1280) {
        await factories.createPage(user.homeDriveId, { type: 'DOCUMENT', title: 'Alignment mention target' });
        await input.fill('');
        await scope.getByRole('button', { name: 'Mention a page' }).click();
        await expect(input).toHaveValue('@');
        const picker = page.locator('#retained-portals [data-retained-picker="mention"]');
        await picker.getByPlaceholder('Search mentions...').fill('Alignment mention target');
        await picker.getByRole('option').filter({ hasText: 'Alignment mention target' }).first().click();
        await expect(overlay.locator('span.underline')).toHaveText('@Alignment mention target');
        await expectGlyph(input, 1, 0.5);
      }

      if (width === 1280) {
        await input.fill('Plain draft');
        await expect(overlay).toHaveCount(0);
        await input.evaluate((el) => {
          const container = el.parentElement!;
          container.style.flex = '0 0 301.25px';
          container.style.transform = 'scale(0.8)';
          container.style.transformOrigin = 'top left';
        });

        const plainWidth = await readWidth();
        expect(plainWidth).toBeCloseTo(120.5, 3);
        await insertPlan(input);
        await expect(overlay).toHaveText('/plan');
        expect(await readWidth()).toBe(plainWidth);
        await expect.poll(async () => {
          const display = await overlay.evaluate((el) => el.getBoundingClientRect());
          const native = await input.evaluate((el) => el.getBoundingClientRect());
          return Math.max(Math.abs(display.width - native.width), Math.abs(display.height - native.height));
        }).toBeLessThanOrEqual(0.02);
        await record(input, 'scaled-tokenized-composer', info);
        await input.fill('Plain draft');
        await expect(overlay).toHaveCount(0);
        expect(await readWidth()).toBe(plainWidth);
      }
    } finally {
      await context.close();
      await deleteUsers([user.id]);
    }
  });
}
