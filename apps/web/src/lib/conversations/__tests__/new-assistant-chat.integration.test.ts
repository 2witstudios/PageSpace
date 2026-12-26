// @vitest-environment node
/** Where a new assistant chat goes. Requires DATABASE_URL → a migrated Postgres. */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '@pagespace/db/db';
import { and, eq } from '@pagespace/db/operators';
import { users } from '@pagespace/db/schema/auth';
import { drives, pages } from '@pagespace/db/schema/core';
import { factories } from '@pagespace/db/test/factories';
import { deleteDrives } from '@pagespace/db/test/cleanup';
import * as provisioning from '@pagespace/lib/agents/provision-imago-agents';
import * as homes from '@pagespace/lib/onboarding/home-drive';
import { loggers } from '@pagespace/lib/logging/logger-config';
import { readBuiltinAgents } from '@/lib/agents/builtin-agent-pointers';
import { ensureTestDb } from '@/test/ensure-test-db';
import { NewChatPlaceUnavailableError, pageForNewAssistantChat } from '../new-assistant-chat';

let userId: string;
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
  it("answers the person's Imago page", async () => {
    await home();
    const { agents } = await provisioning.provisionImagoAgents(userId);
    expect(await ask()).toBe(agents.imago);
  });

  it('gives someone without a Home one, with its page, once also when two chats start together', async () => {
    const [first, second] = await Promise.all([pageForNewAssistantChat(userId, 'workspace'), pageForNewAssistantChat(userId, 'agent-tool')]);
    expect([first, second]).toEqual([await recorded(), first]);
    expect((await homesOf()).length).toBe(1);
  });

  it.each(['workspace', 'new-workspace', 'agent-tool', 'voice'] as const)('refuses at %s when the page cannot be made, and can be asked again', async (at) => {
    await home();
    const warn = vi.spyOn(loggers.api, 'warn').mockImplementation(() => undefined);
    const make = vi.spyOn(provisioning, 'provisionImagoAgents').mockRejectedValue(new TypeError('no'));
    await expect(pageForNewAssistantChat(userId, at)).rejects.toThrow(NewChatPlaceUnavailableError);
    // It names the place and the cause, but not whose chat it is.
    expect(warn.mock.calls).toEqual([['No page for a new assistant chat', { at, error: 'TypeError' }]]);
    make.mockRestore();
    expect(await pageForNewAssistantChat(userId, at)).toBe(await recorded());
  });

  it('refuses when the Home cannot be made', async () => {
    vi.spyOn(homes, 'provisionHomeDriveIfNeeded').mockRejectedValue(new TypeError('no'));
    vi.spyOn(loggers.api, 'warn').mockImplementation(() => undefined);
    await expect(ask()).rejects.toThrow(NewChatPlaceUnavailableError);
    expect(await homesOf()).toEqual([]);
  });

  it('makes the page for someone who has none, and replaces one in the trash', async () => {
    await home();
    const first = await ask();
    expect(await recorded()).toBe(first);

    await db.update(pages).set({ isTrashed: true }).where(eq(pages.id, first));
    const second = await ask();
    expect(await recorded()).toBe(second);
    expect(second).not.toBe(first);
  });
});
