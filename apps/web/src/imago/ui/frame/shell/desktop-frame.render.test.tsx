import { describe, test } from 'vitest';
import { assert } from 'riteway/vitest';
import { createElement as h } from 'react';
import { renderToString } from 'react-dom/server';
import { NO_SIZES } from '../pane-resize/pane-sizes';
import { layoutFor } from './workspace-layout';
import { stageFor } from '../stage/stage';
import { renderTabBar } from '../tabs/tab-bar.render';
import { renderShell } from './shell.render';

const shell = (desktopFrame: boolean | undefined, pageMovesWindow = false): string => {
  const stage = stageFor('/drive-1');
  const workspace = layoutFor(stage, {
    collapsedSections: [], imagoCollapsed: false, imagoClosed: false,
    phoneDrawerOpen: false, phoneAsking: false, sizes: NO_SIZES,
  }, { tier: 'desktop', rowWidth: null });
  return renderToString(
    renderShell({
      stage,
      hydrated: true,
      workspace,
      tier: 'desktop',
      desktopFrame,
      pageMovesWindow,
      rail: h('p', null, 'rail'),
      banner: h('p', null, 'banner'),
      tabBar: h('p', null, 'tabs'),
      list: h('p', null, 'list'),
      object: h('p', null, 'object'),
      chat: h('p', null, 'chat'),
      empty: h('p', null, 'empty'),
      palette: h('p', null, 'palette'),
    }),
  );
};

describe('renderShell() under the desktop app', () => {
  test('the frame root carries the marker only when desktopFrame is set', () => {
    assert({
      given: 'the shell rendered with and without the desktop frame',
      should: 'mark the root with data-desktop-frame only for the desktop app',
      actual: [shell(true).includes('data-desktop-frame=""'), shell(false).includes('data-desktop-frame'), shell(undefined).includes('data-desktop-frame')],
      expected: [true, false, false],
    });
  });

  test('the spine is a drag region, so its top sits under the traffic lights', () => {
    assert({
      given: 'the shell rendered under the desktop app',
      should: 'mark the Sections spine as a drag region',
      actual: /<nav[^>]*aria-label="Sections"[^>]*data-desktop-drag=""/.test(shell(true)),
      expected: true,
    });
  });
});

describe('renderShell() drag areas', () => {
  test('the frame says when the page moves the window', () => {
    assert({
      given: 'the desktop frame with and without the page moving the window',
      should: 'carry data-page-moves-window, which turns the native drag regions off, only for the first',
      actual: [shell(true, true).includes('data-page-moves-window=""'), shell(true).includes('data-page-moves-window')],
      expected: [true, false],
    });
  });

  test('the bezel above the sheet drags the window, in the desktop app only', () => {
    const bezel = /<div class="[^"]*h-2[^"]*" data-desktop-drag=""/;
    assert({
      given: 'the shell rendered with and without the desktop frame',
      should: 'add the draggable bezel only for the desktop app, and mark the columns the drag CSS resets',
      actual: [bezel.test(shell(true)), bezel.test(shell(false)), shell(true).includes('data-columns=""')],
      expected: [true, false, true],
    });
  });
});

describe('renderTabBar() drag region', () => {
  test('the tab strip is a drag region, and the Back, Forward and New tab controls stay clickable', () => {
    const html = renderToString(
      renderTabBar({
        tabs: h('div', { role: 'tab' }, 'Plan'),
        canBack: false,
        canForward: false,
        onBack: () => {},
        onForward: () => {},
        onNew: () => {},
      }),
    );
    assert({
      given: 'the tab bar rendered with one open tab',
      should: 'mark the trough, the tablist and the empty strip after New tab as drag regions, without marking the tabs or buttons',
      actual: [
        /data-desktop-drag=""[^>]*>[\s\S]*role="tablist"/.test(html),
        /role="tablist"[^>]*data-desktop-drag=""/.test(html),
        /aria-label="New tab"[\s\S]*<div data-desktop-drag=""/.test(html),
        html.split('data-desktop-drag').length - 1,
      ],
      expected: [true, true, true, 3],
    });
  });
});
