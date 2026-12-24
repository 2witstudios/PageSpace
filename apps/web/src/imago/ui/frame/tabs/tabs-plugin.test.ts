import { describe, test } from 'vitest';
import { assert } from 'riteway/vitest';
import { createInitialState } from '../../store/state';
import type { UiState } from '../../store/state';
import { newTab, serializeTabs } from './tabs-model';
import { tabsPlugin, type SyncTabs } from './tabs-plugin';

const { syncTabs, setTabs, activateTab, openBackgroundTab, openNewTab, setNewTabPending, stepBack, stepForward } = tabsPlugin.transactions;
const key = 'imago:tabs:d1';
const stored = serializeTabs({ tabs: [newTab('p', '/d1/files/pricing')], active: 'p' });
const nav = (path: string, extra: Partial<SyncTabs> = {}): SyncTabs => ({ key, stored: null, path, id: `id-${path}`, pop: false, ...extra });
const paths = (state: UiState) => state.resources.openTabs.map((tab) => tab.path);
const first = () => syncTabs(createInitialState(), nav('/d1/files/pricing', { stored }));

describe('tabsPlugin (IMC-1.5)', () => {
  test('first navigation in a drive reads its stored tabs', () => {
    const legacy = JSON.stringify([{ path: '/d1/files/pricing' }]);
    const state = syncTabs(createInitialState(), nav('/d1/files/plan', { stored: legacy }));
    const withActive = syncTabs(createInitialState(), nav('/d1/files/plan', { stored }));
    assert({
      given: "a drive's stored tabs and a page none of them shows, with and without a stored active tab",
      should: 'open the page as a new active tab, or load it into the stored active tab',
      actual: [paths(state), state.resources.activeTab, paths(withActive), withActive.resources.activeTab],
      expected: [['/d1/files/pricing', '/d1/files/plan'], 'id-/d1/files/plan', ['/d1/files/plan'], 'p'],
    });
  });

  test('first navigation onto a stored tab', () => {
    const state = first();
    assert({
      given: 'a reload on a page a stored tab shows',
      should: 'make that tab active, opening nothing',
      actual: [paths(state), state.resources.activeTab],
      expected: [['/d1/files/pricing'], 'p'],
    });
  });

  test('navigating loads into the active tab', () => {
    const next = syncTabs(first(), nav('/d1/files/plan'));
    assert({
      given: 'a stored tab open and another page opened from it',
      should: 'load it into the active tab rather than open a new one',
      actual: [paths(next), next.resources.activeTab, next.resources.openTabs[0]?.back],
      expected: [['/d1/files/plan'], 'p', ['/d1/files/pricing']],
    });
  });

  test('a conversation link is not a step of its own (IMX-4.6)', () => {
    const link = syncTabs(first(), nav('/c/conv-1'));
    const opened = syncTabs(link, nav('/home/agents?workspace=w1&c=conv-1&scope=all'));
    assert({
      given: 'a link to a conversation, then the Console session it leads to',
      should: 'record only the Console, so Back returns to the page before the link',
      actual: [paths(link), paths(opened), opened.resources.openTabs[0]?.back],
      expected: [['/d1/files/pricing'], ['/home/agents?workspace=w1&c=conv-1&scope=all'], ['/d1/files/pricing']],
    });
  });

  test('a section index loads into the active tab as a step', () => {
    const next = syncTabs(first(), nav('/d1/files'));
    assert({
      given: 'the viewer goes to the Files section from a page in the active tab',
      should: 'load the section into that tab, with the page as its Back',
      actual: [paths(next), next.resources.activeTab, next.resources.openTabs[0]?.back],
      expected: [['/d1/files'], 'p', ['/d1/files/pricing']],
    });
  });

  test('a section index with no tab active opens nothing', () => {
    const next = syncTabs(createInitialState(), nav('/d1/files'));
    assert({
      given: 'the viewer on a section index with no tab active (nothing open, or the page just closed)',
      should: 'open no tab, leaving Imago as the middle’s ground',
      actual: [paths(next), next.resources.activeTab],
      expected: [[], null],
    });
  });

  test('the chat loads into the active tab too', () => {
    const next = syncTabs(first(), nav('/d1'));
    assert({
      given: 'the viewer goes to the drive chat from a page in the active tab',
      should: 'load the chat into that tab',
      actual: [paths(next), next.resources.activeTab],
      expected: [['/d1'], 'p'],
    });
  });

  test('another drive', () => {
    const other = syncTabs(first(), nav('/d2/files/x', { key: 'imago:tabs:d2' }));
    assert({
      given: 'a second drive with nothing stored',
      should: 'show only that drive’s tabs',
      actual: paths(other),
      expected: ['/d2/files/x'],
    });
  });

  test('Back and Forward step the active tab', () => {
    const there = syncTabs(first(), nav('/d1/files/plan'));
    const back = stepBack(there, undefined);
    assert({
      given: 'two pages visited in one tab, then Back, then Forward',
      should: 'move that tab each way',
      actual: [paths(back), paths(stepForward(back, undefined))],
      expected: [['/d1/files/pricing'], ['/d1/files/plan']],
    });
  });

  test('Back is per tab', () => {
    const there = syncTabs(first(), nav('/d1/files/plan'));
    const withSecond = syncTabs(setNewTabPending(there, true), nav('/d1/files/notes'));
    assert({
      given: 'a second tab opened with New tab',
      should: 'give it no Back, while the first tab keeps its own',
      actual: withSecond.resources.openTabs.map((tab) => tab.back),
      expected: [['/d1/files/pricing'], []],
    });
  });

  test('the browser’s Back rewinds the active tab', () => {
    const there = syncTabs(first(), nav('/d1/files/plan'));
    const popped = syncTabs(there, nav('/d1/files/pricing', { pop: true }));
    assert({
      given: 'the browser’s Back to the previous page',
      should: 'move the tab back, keeping the page it left as Forward',
      actual: [paths(popped), popped.resources.openTabs[0]?.back, popped.resources.openTabs[0]?.forward],
      expected: [['/d1/files/pricing'], [], ['/d1/files/plan']],
    });
  });

  test('the browser’s Back to a page another tab shows', () => {
    const opened = openNewTab(first(), { path: '/d1', id: 'new' });
    const home = syncTabs(opened, nav('/d1'));
    const popped = syncTabs(home, nav('/d1/files/pricing', { pop: true, direction: 'back' }));
    assert({
      given: 'New tab from a page, then the browser’s Back to that page',
      should: 'return to the tab showing it rather than loading it into the new tab',
      actual: [paths(popped), popped.resources.activeTab],
      expected: [['/d1/files/pricing', '/d1'], 'p'],
    });
  });

  test('New tab', () => {
    const next = syncTabs(setNewTabPending(first(), true), nav('/d1/files/plan'));
    assert({
      given: 'New tab asked for, then a page opened',
      should: 'open it as a new active tab and clear the request',
      actual: [paths(next), next.resources.activeTab, next.resources.newTabPending],
      expected: [['/d1/files/pricing', '/d1/files/plan'], 'id-/d1/files/plan', false],
    });
  });

  test('openNewTab', () => {
    const opened = openNewTab(first(), { path: '/d1', id: 'new' });
    const filled = syncTabs(opened, nav('/d1/files/plan'));
    const home = syncTabs(opened, nav('/d1'));
    assert({
      given: "New tab on the drive's home, then a page opened from it, or the home itself synced",
      should: 'open an active tab beside the current one, load the page into it, and leave it be on the home',
      actual: [paths(opened), opened.resources.activeTab, paths(filled), filled.resources.openTabs[1]?.back, paths(home)],
      expected: [['/d1/files/pricing', '/d1'], 'new', ['/d1/files/pricing', '/d1/files/plan'], ['/d1'], ['/d1/files/pricing', '/d1']],
    });
  });

  test('browser history keeps a presentation tab when Back returns to the chat ground', () => {
    const scope = 'imago:tabs:all';
    const source = '/d1?scope=all';
    const destination = '/d2/files/notes?scope=all';
    const ground = syncTabs(createInitialState(), nav(source, { key: scope }));
    const opened = openBackgroundTab(ground, { path: destination, id: 'notes' });
    const selected = activateTab(opened, 'notes');
    const current = syncTabs(selected, nav(destination, { key: scope }));
    const back = syncTabs(current, nav(source, { key: scope, pop: true, direction: 'back' }));
    const forward = syncTabs(back, nav(destination, { key: scope, pop: true, direction: 'forward' }));
    assert({
      given: 'a scoped background tab opened while no tab was active',
      should: 'preserve the page in the same All drives strip through browser Back and Forward',
      actual: [paths(back), paths(forward), forward.resources.activeTab],
      expected: [[destination], [destination], 'notes'],
    });
  });

  test('selecting a cross-drive background tab keeps both existing tab histories', () => {
    const destination = '/d2/files/notes';
    const opened = openBackgroundTab(first(), { path: destination, id: 'remote' });
    const picked = activateTab(opened, 'remote');
    const remoteTab = { ...newTab('existing-d2', '/d2/files/roadmap'), back: ['/d2/files/summary'] };
    const next = syncTabs(picked, nav(destination, {
      key: 'imago:tabs:d2',
      stored: serializeTabs({ tabs: [remoteTab], active: remoteTab.id }),
    }));
    assert({
      given: 'a background tab from drive two and a separate active tab in each drive',
      should: 'preserve the source selection and open the destination beside the existing tab',
      actual: [picked.resources.activeTab, paths(next), next.resources.openTabs[0]?.back, next.resources.pendingCrossScopeTab],
      expected: ['p', [remoteTab.path, destination], remoteTab.back, null],
    });
  });

  test('openBackgroundTab', () => {
    const next = openBackgroundTab(first(), { path: '/d1/files/plan', id: 'bg' });
    assert({
      given: 'a ⌘-clicked page',
      should: 'add its tab and stay in the active one',
      actual: [paths(next), next.resources.activeTab],
      expected: [['/d1/files/pricing', '/d1/files/plan'], 'p'],
    });
  });

  test('activateTab', () => {
    const withBg = openBackgroundTab(first(), { path: '/d1/files/plan', id: 'bg' });
    assert({
      given: 'a tab clicked, and an id that is not open',
      should: 'make the clicked tab active and ignore the unknown one',
      actual: [activateTab(withBg, 'bg').resources.activeTab, activateTab(withBg, 'gone') === withBg],
      expected: ['bg', true],
    });
  });

  test('setTabs drops a closed active tab', () => {
    assert({
      given: 'the active tab closed',
      should: 'leave no active tab, so the next page opens a new one',
      actual: setTabs(first(), []).resources.activeTab,
      expected: null,
    });
  });

  test('a reload keeps the stored active tab', () => {
    const twin = serializeTabs({ tabs: [newTab('p', '/d1/files/pricing'), newTab('q', '/d1/files/pricing')], active: 'q' });
    assert({
      given: 'two tabs on one page with the second active, then a reload',
      should: 'restore the second as active',
      actual: syncTabs(createInitialState(), nav('/d1/files/pricing', { stored: twin })).resources.activeTab,
      expected: 'q',
    });
  });

  test('the browser’s Forward picks the forward visit', () => {
    const steps = ['/d1/files/plan', '/d1/files/pricing', '/d1/files/ops'].reduce((state, path) => syncTabs(state, nav(path)), first());
    const onPlan = stepBack(stepBack(steps, undefined), undefined);
    const forward = syncTabs(onPlan, nav('/d1/files/pricing', { pop: true, direction: 'forward' }));
    assert({
      given: 'pricing → plan → pricing → ops, Back twice, then the browser’s Forward to pricing',
      should: 'keep ops ahead and pricing behind',
      actual: [forward.resources.openTabs[0]?.back, forward.resources.openTabs[0]?.forward],
      expected: [['/d1/files/pricing', '/d1/files/plan'], ['/d1/files/ops']],
    });
  });
});
