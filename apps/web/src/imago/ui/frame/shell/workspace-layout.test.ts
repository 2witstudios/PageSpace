import { describe, expect, test } from 'vitest';
import { NO_SIZES } from '../pane-resize/pane-sizes';
import { consoleStage, stageFor } from '../stage/stage';
import { layoutFor } from './workspace-layout';

const defaults = {
  collapsedSections: [], imagoCollapsed: false, imagoClosed: false,
  paneSheetOpen: false, phoneDrawerOpen: false, phoneAsking: false, sizes: NO_SIZES,
} as const;

describe('layoutFor', () => {
  test.each([
    '/d1/files/p', '/d1/tasks/view/today', '/d1/messages/channel', '/dm/thread',
    '/d1/calendar/view', '/d1/activity/view', '/d1/workflows/view', '/d1/trash/view',
    '/d1/members/all', '/d1/settings/general', '/account/display',
  ])('projects the same desktop and responsive placements for %s', (pathname) => {
    const stage = stageFor(pathname);
    const desktop = layoutFor(stage, defaults, { tier: 'desktop', rowWidth: 1368 });
    expect(desktop.slots.object).toMatchObject({ placement: 'inline', interactive: true });
    expect(desktop.slots.chat.left).toBe('calc(100% - var(--workspace-drag-imago, 360px))');
    const overlay = layoutFor(stage, defaults, { tier: 'overlay', rowWidth: 1028 });
    expect(overlay.slots.chat.placement).toBe('overlay');
    expect(overlay.slots.object.right).toBe('0px');
    const narrow = layoutFor(stage, { ...defaults, paneSheetOpen: true }, { tier: 'narrow', rowWidth: 728 });
    expect(narrow.slots.list.placement).toBe('overlay');
    expect(narrow.slots.object.left).toBe('0px');
    const phone = layoutFor(stage, defaults, { tier: 'phone', rowWidth: 390 });
    expect(phone).toMatchObject({ phoneScreen: 'object', rail: false });
    expect(phone.slots.chat.interactive).toBe(false);
  });

  test('projects the authorized committed object and context-specific choices', () => {
    const stage = stageFor('/d1/agents');
    const viewport = { tier: 'desktop', rowWidth: 1000 } as const;
    const choices = { ...defaults, collapsedSections: ['tasks'] as const, imagoClosed: true, sizes: { left: 480, imago: 720 } };
    const ground = layoutFor(stage, choices, viewport);
    expect(ground.columns.imago).toBe('none');
    expect(ground.slots.empty.placement).toBe('inline');
    const session = layoutFor(consoleStage(stage, true), choices, viewport);
    expect(session.columns.imago).toBe('docked');
    expect(session.docked.left?.width).toBe(300);
    expect(session.docked.imago?.width).toBe(300);
    expect(layoutFor(consoleStage(stage, true), choices, viewport, true).slots.list.interactive).toBe(false);
  });

  test.each(['overlay', 'narrow'] as const)('keeps missing-drive recovery reachable in %s', (tier) => {
    const stage = stageFor('/missing/files/page');
    const viewport = { tier, rowWidth: 728 };
    const missing = layoutFor(stage, defaults, viewport, true);
    expect(missing.chatOverlay).toBe(false);
    expect(missing.slots.chat.interactive).toBe(false);
    expect(missing.slots.object.interactive).toBe(true);
    expect(missing.slots.object.left).toBe('0px');
    expect(missing.slots.object.right).toBe('0px');
  });

  test('keeps a phone document behind Ask and makes the drawer modal', () => {
    const stage = stageFor('/d1/files/p');
    const viewport = { tier: 'phone', rowWidth: 390 } as const;
    const asking = layoutFor(stage, { ...defaults, phoneAsking: true }, viewport);
    expect(asking.slots.object).toMatchObject({ placement: 'screen', interactive: false });
    expect(asking.slots.chat).toMatchObject({ placement: 'overlay', interactive: true });
    expect(layoutFor(stage, { ...defaults, phoneAsking: true, phoneDrawerOpen: true }, viewport).slots.chat.interactive).toBe(false);
  });
});
