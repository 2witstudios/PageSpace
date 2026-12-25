import { describe, test } from 'vitest';
import { assert } from 'riteway/vitest';
import {
  exportFormatsFor,
  favoriteLabel,
  homePageLabel,
  pageActionGroups,
  pageActionsLabel,
  protectLabel,
  publishMenuStateOf,
  type PageActionItem,
  type PageActionsState,
  type PublishMenuState,
  type PublishStatusView,
} from './page-actions-model';

const base: PageActionsState = {
  pageType: 'DOCUMENT',
  isFavorite: false,
  isPrivate: false,
  isHomePage: false,
  canSetFrontPage: false,
  surface: 'row',
  publish: null,
  browserTabs: true,
};

const labelsOf = (state: PageActionsState): string[][] =>
  pageActionGroups(state).map((group) => group.map((item) => item.label));

describe('pageActionGroups() (IMC-9.3)', () => {
  test('the menu is titled for the page', () => {
    assert({
      given: 'a page called Q4 Launch Plan',
      should: 'label the menu "Page actions for <title>"',
      actual: pageActionsLabel('Q4 Launch Plan'),
      expected: 'Page actions for Q4 Launch Plan',
    });
  });

  test('a document row offers the full action set in PageTreeItem order, grouped as the board groups them (IMX-6.3)', () => {
    assert({
      given: 'a document on a row, the viewer cannot manage the drive of',
      should: 'list Open in new tab, copy link, child, rename, share, favorite, protect, permissions | history, Export | select, move, copy | trash',
      actual: labelsOf(base),
      expected: [
        ['Open in new tab', 'Copy page link', 'Add child page', 'Rename', 'Share', 'Favorite', 'Protect page', 'Permissions'],
        ['Version history', 'Export'],
        ['Select multiple', 'Move to...', 'Copy to...'],
        ['Trash'],
      ],
    });
  });

  test('the native app offers no new tab', () => {
    assert({
      given: 'the menu in the iOS app, where a new tab is Safari, without the session',
      should: 'leave Open in new tab out, as classic hides its tab actions on native',
      actual: labelsOf({ ...base, browserTabs: false })[0],
      expected: ['Copy page link', 'Add child page', 'Rename', 'Share', 'Favorite', 'Protect page', 'Permissions'],
    });
  });

  test('the labels follow the page state', () => {
    assert({
      given: 'a favorite, protected page',
      should: 'offer Unfavorite and Unprotect page',
      actual: [favoriteLabel(true), protectLabel(true)],
      expected: ['Unfavorite', 'Unprotect page'],
    });
  });

  test('the site front page item is only for who can set it', () => {
    assert({
      given: 'a viewer who can set the front page, on another page',
      should: 'offer Set as site front page after Permissions',
      actual: labelsOf({ ...base, canSetFrontPage: true }).at(0)?.slice(7),
      expected: ['Permissions', 'Set as site front page'],
    });
  });

  test('the label flips when the page is the front page', () => {
    assert({
      given: 'the site front page',
      should: 'offer Remove as site front page',
      actual: homePageLabel(true),
      expected: 'Remove as site front page',
    });
  });
});

describe('exportFormatsFor()', () => {
  test('documents export as DOCX and Markdown; sheets as CSV and Excel', () => {
    assert({
      given: 'a document and a sheet',
      should: 'name each type\'s formats',
      actual: [exportFormatsFor('DOCUMENT'), exportFormatsFor('SHEET')],
      expected: [['docx', 'markdown'], ['csv', 'xlsx']],
    });
  });
});

const PUBLISHED: PublishMenuState = { kind: 'published', url: 'https://pub.example/plan', stale: false };
const STALE: PublishMenuState = { kind: 'published', url: 'https://pub.example/plan', stale: true };
const UNPUBLISHED: PublishMenuState = { kind: 'unpublished' };

/** The page group (second) as labels; a submenu writes "Label ▸". */
const pageGroupOf = (state: PageActionsState): string[] =>
  (pageActionGroups(state).at(1) ?? []).map((item) => (item.kind === 'published' || item.kind === 'format' || item.kind === 'export' ? `${item.label} ▸` : item.label));

describe('pageActionGroups() — the page group, by type × surface × publish state', () => {
  const head = (pageType: PageActionsState['pageType'], publish: PublishMenuState | null): PageActionsState => ({ ...base, pageType, surface: 'head', publish });

  test.each([
    ['DOCUMENT', null, ['Version history', 'Format ▸', 'Export ▸', 'Print']],
    ['DOCUMENT', UNPUBLISHED, ['Version history', 'Publish to web', 'Format ▸', 'Export ▸', 'Print']],
    ['DOCUMENT', PUBLISHED, ['Version history', 'Published ▸', 'Format ▸', 'Export ▸', 'Print']],
    ['SHEET', null, ['Version history', 'Export ▸', 'Print']],
    ['SHEET', UNPUBLISHED, ['Version history', 'Publish to web', 'Export ▸', 'Print']],
    ['SHEET', PUBLISHED, ['Version history', 'Published ▸', 'Export ▸', 'Print']],
    ['TASK_LIST', null, ['Version history']],
    ['TASK_LIST', UNPUBLISHED, ['Version history', 'Publish to web']],
    ['TASK_LIST', PUBLISHED, ['Version history', 'Published ▸']],
    ['CANVAS', null, ['Version history']],
    ['CODE', UNPUBLISHED, ['Version history', 'Publish to web']],
    ['FOLDER', null, ['Version history']],
  ] as const)('the head of a %s, publish %o', (pageType, publish, expected) => {
    assert({
      given: `a ${pageType} head with publish ${publish === null ? 'hidden' : publish.kind}`,
      should: 'offer Version history, Publish, Format (documents), Export and Print (types that export)',
      actual: pageGroupOf(head(pageType, publish)),
      expected: [...expected],
    });
  });

  test.each([
    ['DOCUMENT', ['Version history', 'Published', 'Export']],
    ['SHEET', ['Version history', 'Published', 'Export']],
    ['TASK_LIST', ['Version history', 'Published']],
    ['FOLDER', ['Version history', 'Published']],
  ] as const)('a %s row gets the head\'s page tools but Format and Print (IMX-6.3)', (pageType, expected) => {
    assert({
      given: `a ${pageType} row with a publish state`,
      should: 'offer Version history, Publish and Export, and leave out Format and Print, which act on the open page',
      actual: pageActionGroups({ ...base, pageType, surface: 'row', publish: PUBLISHED })
        .flat()
        .filter((item) => ['history', 'publish', 'published', 'format', 'export', 'print'].includes(item.kind))
        .map((item) => item.label),
      expected: [...expected],
    });
  });

  test('the head keeps the other groups unchanged around the page group', () => {
    assert({
      given: 'a sheet head',
      should: 'put the page group second, between navigation and the tree group, Share left to the head\'s own button',
      actual: labelsOf({ ...base, pageType: 'SHEET', surface: 'head', publish: null }),
      expected: [
        ['Open in new tab', 'Copy page link', 'Add child page', 'Rename', 'Favorite', 'Protect page', 'Permissions'],
        ['Version history', 'Export', 'Print'],
        ['Select multiple', 'Move to...', 'Copy to...'],
        ['Trash'],
      ],
    });
  });

  const publishedOf = (publish: PublishMenuState): string[][] => {
    const item = pageActionGroups(head('DOCUMENT', publish)).flat().find((candidate): candidate is Extract<PageActionItem, { kind: 'published' }> => candidate.kind === 'published');
    return (item?.groups ?? []).map((group) => group.map((entry) => entry.label));
  };

  test('a published page opens a Published submenu', () => {
    assert({
      given: 'a published page whose live copy is current',
      should: 'offer Open published page, Copy link, Publish settings… | Unpublish',
      actual: publishedOf(PUBLISHED),
      expected: [['Open published page', 'Copy link', 'Publish settings…'], ['Unpublish']],
    });
  });

  test('a stale published page offers Publish changes', () => {
    assert({
      given: 'a published page with changes not yet live',
      should: 'add Publish changes after Copy link',
      actual: publishedOf(STALE),
      expected: [['Open published page', 'Copy link', 'Publish changes', 'Publish settings…'], ['Unpublish']],
    });
  });

  test('Open published page carries the published URL', () => {
    const item = pageActionGroups(head('DOCUMENT', PUBLISHED)).flat().find((candidate) => candidate.kind === 'published');
    assert({
      given: 'a published page',
      should: 'link Open published page to its URL',
      actual: item?.kind === 'published' ? item.groups[0]?.[0] : undefined,
      expected: { kind: 'open-published', label: 'Open published page', url: 'https://pub.example/plan' },
    });
  });

  test('Format offers Rich text and Markdown', () => {
    const item = pageActionGroups(head('DOCUMENT', null)).flat().find((candidate) => candidate.kind === 'format');
    assert({
      given: 'a document head',
      should: 'offer the two formats',
      actual: item?.kind === 'format' ? item.choices.map((choice) => choice.label) : [],
      expected: ['Rich text', 'Markdown'],
    });
  });
});

describe('publishMenuStateOf()', () => {
  const status = (overrides: Partial<PublishStatusView> = {}): PublishStatusView => ({
    published: false,
    url: null,
    available: true,
    canEdit: true,
    isStale: false,
    ...overrides,
  });

  test('hidden while loading, where unavailable, for a viewer who cannot edit, and for a canvas', () => {
    assert({
      given: 'no status yet, publishing unavailable, a view-only viewer, a canvas, a type that cannot publish',
      should: 'offer no Publish',
      actual: [
        publishMenuStateOf('DOCUMENT', true, undefined),
        publishMenuStateOf('DOCUMENT', true, status({ available: false })),
        publishMenuStateOf('DOCUMENT', true, status({ canEdit: false })),
        publishMenuStateOf('CANVAS', true, status()),
        publishMenuStateOf('FOLDER', false, status()),
      ],
      expected: [null, null, null, null, null],
    });
  });

  test('unpublished, published and stale', () => {
    assert({
      given: 'an unpublished page, a published one, and a stale published one',
      should: 'offer Publish to web, or the Published submenu with its URL and staleness',
      actual: [
        publishMenuStateOf('DOCUMENT', true, status()),
        publishMenuStateOf('DOCUMENT', true, status({ published: true, url: 'https://x' })),
        publishMenuStateOf('SHEET', true, status({ published: true, url: 'https://x', isStale: true })),
      ],
      expected: [
        { kind: 'unpublished' },
        { kind: 'published', url: 'https://x', stale: false },
        { kind: 'published', url: 'https://x', stale: true },
      ],
    });
  });

  test('published without a URL reads as unpublished', () => {
    assert({
      given: 'a published status that carries no URL',
      should: 'offer Publish to web, as the classic controls do',
      actual: publishMenuStateOf('DOCUMENT', true, status({ published: true, url: null })),
      expected: { kind: 'unpublished' },
    });
  });
});
