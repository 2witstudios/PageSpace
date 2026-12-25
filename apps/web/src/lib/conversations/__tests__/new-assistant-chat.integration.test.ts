// @vitest-environment node
/** Where a new assistant chat goes. Requires DATABASE_URL → a migrated Postgres. */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '@pagespace/db/db';
import { eq } from '@pagespace/db/operators';
import { users } from '@pagespace/db/schema/auth';
import { drives, pages } from '@pagespace/db/schema/core';
import { featureFlagUserOverrides } from '@pagespace/db/schema/feature-flags';
import { factories } from '@pagespace/db/test/factories';
import { provisionImagoAgents } from '@pagespace/lib/agents/provision-imago-agents';
import * as flags from '@pagespace/lib/feature-flags/feature-flag-repository';
import { loggers } from '@pagespace/lib/logging/logger-config';
import { readBuiltinAgents } from '@/lib/agents/builtin-agent-pointers';
import { ensureTestDb } from '@/test/ensure-test-db';
import { driveForNewAssistantChat, pageForNewAssistantChat } from '../new-assistant-chat';

let userId: string;
const setting = (enabled: boolean) => db.insert(featureFlagUserOverrides).values({ flagKey: 'assistant_page_chats', userId, enabled })
  .onConflictDoUpdate({ target: [featureFlagUserOverrides.flagKey, featureFlagUserOverrides.userId], set: { enabled } });
const home = () => factories.createDrive(userId, { kind: 'HOME', name: 'Home', slug: 'home' });
const ask = () => pageForNewAssistantChat(userId, 'voice');
const recorded = async () => (await readBuiltinAgents(userId)).agents.find((agent) => agent.key === 'imago')!.pageId;

beforeAll(ensureTestDb);
beforeEach(async () => { userId = (await factories.createUser()).id; });
afterEach(async () => {
  vi.restoreAllMocks();
  await db.delete(drives).where(eq(drives.ownerId, userId));
  await db.delete(users).where(eq(users.id, userId));
});

describe('pageForNewAssistantChat', () => {
  it('answers the Imago page only while the setting is on', async () => {
    await home();
    const { agents } = await provisionImagoAgents(userId);
    expect(await ask()).toBeNull();
    await setting(true);
    expect(await ask()).toBe(agents.imago);
    await setting(false);
    expect(await ask()).toBeNull();
  });

  it('counts a setting that cannot be read as off, and makes no page', async () => {
    await home();
    await setting(true);
    vi.spyOn(flags, 'isFeatureEnabled').mockRejectedValue(new TypeError('unreadable'));
    const warn = vi.spyOn(loggers.api, 'warn').mockImplementation(() => undefined);
    expect(await ask()).toBeNull();
    expect(await recorded()).toBeNull();
    expect(warn.mock.calls).toEqual([['New assistant chat made without a page', { at: 'voice', reason: 'setting_unreadable', error: 'TypeError' }]]);
    expect(await driveForNewAssistantChat(userId)).toBeNull();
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

  it('answers null without a Home, and logs the place and the cause but not whose chat it is', async () => {
    await setting(true);
    const warn = vi.spyOn(loggers.api, 'warn').mockImplementation(() => undefined);
    expect(await ask()).toBeNull();
    expect(warn.mock.calls).toEqual([['New assistant chat made without a page', { at: 'voice', reason: 'no_home' }]]);
  });
});

describe('driveForNewAssistantChat', () => {
  it('answers Home while the setting is on, with or without a page yet, and makes no page', async () => {
    const { id } = await home();
    expect(await driveForNewAssistantChat(userId)).toBeNull();
    await setting(true);
    expect(await driveForNewAssistantChat(userId)).toBe(id);
    expect(await recorded()).toBeNull();
    await provisionImagoAgents(userId);
    expect(await driveForNewAssistantChat(userId)).toBe(id);
  });
});
