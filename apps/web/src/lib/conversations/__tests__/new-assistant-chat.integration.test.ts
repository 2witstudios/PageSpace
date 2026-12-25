// @vitest-environment node
/** Where a new assistant chat goes. Requires DATABASE_URL → a migrated Postgres. */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '@pagespace/db/db';
import { and, eq } from '@pagespace/db/operators';
import { users } from '@pagespace/db/schema/auth';
import { drives, pages } from '@pagespace/db/schema/core';
import { featureFlagUserOverrides } from '@pagespace/db/schema/feature-flags';
import { factories } from '@pagespace/db/test/factories';
import { deleteDrives } from '@pagespace/db/test/cleanup';
import * as provisioning from '@pagespace/lib/agents/provision-imago-agents';
import * as flags from '@pagespace/lib/feature-flags/feature-flag-repository';
import * as homes from '@pagespace/lib/onboarding/home-drive';
import { loggers } from '@pagespace/lib/logging/logger-config';
import * as pointers from '@/lib/agents/builtin-agent-pointers';
import { readBuiltinAgents } from '@/lib/agents/builtin-agent-pointers';
import { ensureTestDb } from '@/test/ensure-test-db';
import { driveForNewAssistantChat, NewChatPlaceUnavailableError, pageForNewAssistantChat } from '../new-assistant-chat';

let userId: string;
const setting = (enabled: boolean) => db.insert(featureFlagUserOverrides).values({ flagKey: 'assistant_page_chats', userId, enabled })
  .onConflictDoUpdate({ target: [featureFlagUserOverrides.flagKey, featureFlagUserOverrides.userId], set: { enabled } });
const home = () => factories.createDrive(userId, { kind: 'HOME', name: 'Home', slug: 'home' });
const homesOf = () => db.select({ id: drives.id }).from(drives).where(and(eq(drives.ownerId, userId), eq(drives.kind, 'HOME')));
const ask = () => pageForNewAssistantChat(userId, 'voice');
const recorded = async () => (await readBuiltinAgents(userId)).agents.find((agent) => agent.key === 'imago')!.pageId;

beforeAll(ensureTestDb);
beforeEach(async () => { userId = (await factories.createUser()).id; });
afterEach(async () => {
  vi.restoreAllMocks();
  await deleteDrives(eq(drives.ownerId, userId));
  await db.delete(users).where(eq(users.id, userId));
});

describe('pageForNewAssistantChat', () => {
  it('answers the Imago page unless the setting is turned off', async () => {
    await home();
    const { agents } = await provisioning.provisionImagoAgents(userId);
    expect(await ask()).toBe(agents.imago);
    await setting(false);
    expect(await ask()).toBeNull();
    await setting(true);
    expect(await ask()).toBe(agents.imago);
  });

  it('counts a setting that cannot be read as off, and makes no page', async () => {
    await home();
    await setting(true);
    vi.spyOn(flags, 'isFeatureEnabled').mockRejectedValue(new TypeError('unreadable'));
    const warn = vi.spyOn(loggers.api, 'warn').mockImplementation(() => undefined);
    expect(await ask()).toBeNull();
    expect(await recorded()).toBeNull();
    expect(warn.mock.calls).toEqual([['New assistant chat has no page', { at: 'voice', reason: 'setting_unreadable', error: 'TypeError' }]]);
    await expect(driveForNewAssistantChat(userId)).rejects.toThrow('unreadable');
  });

  it.each(['first-message', 'wallet-choice'] as const)('at a %s, where who pays was shown, refuses when the setting cannot be read or the page cannot be made', async (at) => {
    await home();
    await setting(true);
    vi.spyOn(loggers.api, 'warn').mockImplementation(() => undefined);
    const read = vi.spyOn(flags, 'isFeatureEnabled').mockRejectedValue(new TypeError('unreadable'));
    await expect(pageForNewAssistantChat(userId, at)).rejects.toThrow(NewChatPlaceUnavailableError);
    read.mockRestore();
    const make = vi.spyOn(provisioning, 'provisionImagoAgents').mockRejectedValue(new Error('no'));
    await expect(pageForNewAssistantChat(userId, at)).rejects.toThrow(NewChatPlaceUnavailableError);
    make.mockRestore();
    expect(await pageForNewAssistantChat(userId, at)).toBe(await recorded());
  });

  it('gives someone without a Home one, with its page, once also when two chats start together', async () => {
    const [first, second] = await Promise.all([pageForNewAssistantChat(userId, 'first-message'), pageForNewAssistantChat(userId, 'wallet-choice')]);
    expect(first).not.toBeNull();
    expect([first, second]).toEqual([await recorded(), first]);
    expect((await homesOf()).length).toBe(1);
  });

  it('refuses where who pays was shown, and elsewhere makes the chat on no page, when the Home cannot be made', async () => {
    vi.spyOn(homes, 'provisionHomeDriveIfNeeded').mockRejectedValue(new TypeError('no'));
    const warn = vi.spyOn(loggers.api, 'warn').mockImplementation(() => undefined);
    for (const at of ['first-message', 'wallet-choice'] as const) {
      await expect(pageForNewAssistantChat(userId, at)).rejects.toThrow(NewChatPlaceUnavailableError);
    }
    warn.mockClear();
    expect(await ask()).toBeNull();
    // It names the place and the cause, but not whose chat it is.
    expect(warn.mock.calls).toEqual([['New assistant chat has no page', { at: 'voice', reason: 'failed', error: 'TypeError' }]]);
    await expect(driveForNewAssistantChat(userId)).rejects.toThrow('no');
    expect(await homesOf()).toEqual([]);
  });

  it('makes the page for someone who has none, and replaces one in the trash', async () => {
    await home();
    await setting(true);
    const first = await ask();
    expect(first).not.toBeNull();
    expect(await recorded()).toBe(first);

    await db.update(pages).set({ isTrashed: true }).where(eq(pages.id, first!));
    const second = await ask();
    expect(second).not.toBeNull();
    expect(second).not.toBe(first);
  });
});

describe('driveForNewAssistantChat', () => {
  it('answers Home unless the setting is turned off, with or without a page yet, and makes no page', async () => {
    const { id } = await home();
    expect(await driveForNewAssistantChat(userId)).toBe(id);
    await setting(false);
    expect(await driveForNewAssistantChat(userId)).toBeNull();
    await setting(true);
    expect(await recorded()).toBeNull();
    await provisioning.provisionImagoAgents(userId);
    expect(await driveForNewAssistantChat(userId)).toBe(id);
  });

  it('gives someone without a Home one, and names it', async () => {
    const driveId = await driveForNewAssistantChat(userId);
    expect((await homesOf()).map((drive) => drive.id)).toEqual([driveId]);
  });

  it('names no drive, and throws, when there is a page but its drive is not found', async () => {
    await setting(true);
    vi.spyOn(pointers, 'readBuiltinAgents').mockResolvedValue({ agents: [{ key: 'imago', pageId: 'page-gone' }] } as Awaited<ReturnType<typeof readBuiltinAgents>>);
    await expect(driveForNewAssistantChat(userId)).rejects.toThrow(NewChatPlaceUnavailableError);
  });
});
