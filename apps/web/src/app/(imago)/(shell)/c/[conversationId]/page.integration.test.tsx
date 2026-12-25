import { afterAll, beforeEach, describe, test, vi } from 'vitest';
import { assert } from 'riteway/vitest';
import { createId } from '@paralleldrive/cuid2';
import { isRedirectError } from 'next/dist/client/components/redirect-error';
import { getURLFromRedirectError } from 'next/dist/client/components/redirect';
import { db, pool } from '@pagespace/db/db';
import { eq } from '@pagespace/db/operators';
import { users } from '@pagespace/db/schema/auth';
import { conversations } from '@pagespace/db/schema/conversations';
import { factories } from '@pagespace/db/test/factories';

// getViewer() is proven in lib/auth/get-viewer.integration.test.ts; the lookup here is real.
const getViewer = vi.hoisted(() => vi.fn());
vi.mock('server-only', () => ({}));
vi.mock('@/imago/lib/auth/get-viewer', () => ({ getViewer }));
const getHomeDrive = vi.hoisted(() => vi.fn());
vi.mock('@pagespace/lib/services/drive-service', () => ({ getHomeDrive }));
const provisionHomeDriveIfNeeded = vi.hoisted(() => vi.fn());
vi.mock('@pagespace/lib/onboarding/home-drive', () => ({ provisionHomeDriveIfNeeded }));
vi.mock('@/imago/ui/tools/agents/load-in-full', () => ({ LoadInFull: () => null }));
vi.mock('@/imago/ui/tools/agents/open-conversation', () => ({ OpenConversation: () => null }));

const { default: ConversationLink } = await import('./page');

const visit = async (conversationId: string, drive?: string, messageId?: string): Promise<unknown> => {
  try {
    const page = await ConversationLink({ params: Promise.resolve({ conversationId }), searchParams: Promise.resolve({ drive, messageId }) });
    return (page as { props: unknown }).props;
  } catch (error) {
    if (isRedirectError(error)) return getURLFromRedirectError(error);
    throw error;
  }
};

const owned: string[] = [];
const conversation = async (userId: string, type: string, contextId: string | null, isActive = true): Promise<string> => {
  const id = createId();
  await db.insert(conversations).values({ id, userId, type, contextId, title: 'Private title', isActive });
  return id;
};

describe('/c/<conversation>', () => {
  beforeEach(() => { getHomeDrive.mockResolvedValue({ id: 'home-1' }); });
  afterAll(async () => {
    for (const id of owned) await db.delete(users).where(eq(users.id, id));
    await pool.end();
  });

  test('whose conversation it is', async () => {
    const viewer = await factories.createUser();
    const other = await factories.createUser();
    owned.push(viewer.id, other.id);
    getViewer.mockResolvedValue({ userId: viewer.id, actor: { kind: 'user', userId: viewer.id } });
    const page = await factories.createPage((await factories.createDrive(viewer.id)).id, { type: 'AI_CHAT' });
    const hidden = await factories.createPage((await factories.createDrive(other.id)).id, { type: 'AI_CHAT' });
    const mine = await conversation(viewer.id, 'global', null);
    const agents = await conversation(viewer.id, 'page', page.id);
    const lost = await conversation(viewer.id, 'page', hidden.id);
    const theirs = await conversation(other.id, 'global', null);
    const deleted = await conversation(viewer.id, 'global', null, false);
    const api = await conversation(viewer.id, 'client', null);

    assert({
      given: 'the viewer’s own conversations',
      should: 'open each, with its agent when it has one',
      actual: [await visit(mine), await visit(agents)],
      expected: [
        { homeDriveId: 'home-1', conversationId: mine, agent: null, messageId: null, otherwise: '/' },
        { homeDriveId: 'home-1', conversationId: agents, agent: { pageId: page.id, driveId: page.driveId }, messageId: null, otherwise: '/' },
      ],
    });
    assert({
      given: 'a link to one message, and a message that is no id',
      should: 'pass on the message only when it is one',
      actual: [await visit(mine, undefined, 'm1'), await visit(mine, undefined, 'a&b=c')],
      expected: ['m1', null].map((messageId) => ({ homeDriveId: 'home-1', conversationId: mine, agent: null, messageId, otherwise: '/' })),
    });
    getHomeDrive.mockResolvedValueOnce(null).mockResolvedValueOnce(null).mockResolvedValueOnce(null);
    provisionHomeDriveIfNeeded.mockResolvedValue({ driveId: 'home-new', created: true });
    assert({
      given: 'a viewer with no Home drive yet',
      should: 'give them one and load the same address again in full, so the shell has it too',
      actual: [await visit(mine), await visit(mine, 'drive-1'), await visit(mine, 'drive-1', 'm1'), provisionHomeDriveIfNeeded.mock.calls],
      expected: [{ address: `/c/${mine}` }, { address: `/c/${mine}?drive=drive-1` }, { address: `/c/${mine}?drive=drive-1&messageId=m1` }, [[viewer.id], [viewer.id], [viewer.id]]],
    });
    assert({
      given: 'an id that is missing, somebody else’s, deleted, an API one, or with an agent they can no longer see',
      should: 'open Home, the same answer for each',
      actual: [await visit(createId()), await visit(theirs), await visit(deleted), await visit(api), await visit(lost)],
      expected: ['/d', '/d', '/d', '/d', '/d'],
    });
    assert({
      given: 'somebody else’s and a missing conversation on a drive’s link, and drives that are no ids',
      should: 'open the drive the link named, and Home when it names none',
      actual: [await visit(theirs, 'drive-1'), await visit(createId(), 'drive-1'), await visit(theirs, '//evil.example'), await visit(theirs, '..')],
      expected: ['/d/drive-1', '/d/drive-1', '/d', '/d'],
    });
  });
});
