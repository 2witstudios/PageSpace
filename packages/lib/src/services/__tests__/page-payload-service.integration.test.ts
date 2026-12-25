/**
 * Integration tests for `loadPagePayload`.
 *
 * Requires a running Postgres database with the latest migrations applied.
 * Run via:
 *   ./scripts/test-with-db.sh
 *   bun run --filter '@pagespace/lib' test -- src/services/__tests__/page-payload-service.integration.test.ts
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { factories } from '@pagespace/db/test/factories';
import { deleteDrives } from '@pagespace/db/test/cleanup';
import { db } from '@pagespace/db/db';
import { and, eq, ne, desc } from '@pagespace/db/operators';
import { users } from '@pagespace/db/schema/auth';
import { channelMessages } from '@pagespace/db/schema/chat';
import { conversations } from '@pagespace/db/schema/conversations';
import { pages } from '@pagespace/db/schema/core';
import { pagePermissions, driveMembers } from '@pagespace/db/schema/members';
import { connections } from '@pagespace/db/schema/social';
import { loadPagePayload } from '../page-payload-service';
import { setCells } from '../../sheets/store';
import { PageType } from '../../utils/enums';
import { credentialActor } from '../../permissions/access-actor';

describe('loadPagePayload (integration)', () => {
  beforeEach(async () => {
    await db.delete(channelMessages);
    await db.delete(connections);
    await db.delete(pagePermissions);
    await db.delete(pages);
    await db.delete(driveMembers);
    await deleteDrives(undefined);
    await db.delete(users);
  });

  it('returns the page row, breadcrumb, and empty context for a plain document', async () => {
    const owner = await factories.createUser();
    const drive = await factories.createDrive(owner.id);
    const folder = await factories.createPage(drive.id, { type: 'FOLDER', title: 'Folder', position: 0 });
    const doc = await factories.createPage(drive.id, {
      type: 'DOCUMENT',
      title: 'Doc',
      parentId: folder.id,
      position: 1,
    });

    const payload = await loadPagePayload(credentialActor(owner.id, null), doc.id);

    expect(payload.page.id).toBe(doc.id);
    expect(payload.page.title).toBe('Doc');
    expect(payload.breadcrumb.map((b) => b.id)).toEqual([folder.id, doc.id]);
    expect(payload.breadcrumb[0].title).toBe('Folder');
    expect(payload.context.document?.contentMode).toBe('html');
  });

  it('includes recent channel messages for CHANNEL pages, ordered oldest-first', async () => {
    const owner = await factories.createUser();
    const drive = await factories.createDrive(owner.id);
    const channel = await factories.createPage(drive.id, { type: 'CHANNEL', title: 'general' });

    const earlier = new Date('2026-01-01T00:00:00Z');
    const later = new Date('2026-01-02T00:00:00Z');
    await db.insert(channelMessages).values([
      { content: 'first', pageId: channel.id, userId: owner.id, createdAt: earlier },
      { content: 'second', pageId: channel.id, userId: owner.id, createdAt: later },
    ]);

    const payload = await loadPagePayload(credentialActor(owner.id, null), channel.id);

    expect(payload.context.channelMessages?.map((m) => m.content)).toEqual(['first', 'second']);
  });

  it('includes recent chat messages for AI_CHAT pages and skips inactive ones', async () => {
    const owner = await factories.createUser();
    const drive = await factories.createDrive(owner.id);
    const chat = await factories.createPage(drive.id, { type: 'AI_CHAT', title: 'AI' });

    await factories.createChatMessage(chat.id, { content: 'kept', isActive: true });
    await factories.createChatMessage(chat.id, { content: 'dropped', isActive: false });

    const payload = await loadPagePayload(credentialActor(owner.id, null), chat.id);

    expect(payload.context.chatMessages?.map((m) => m.content)).toEqual(['kept']);
    expect(payload.context.chatMessages?.[0].role).toBeDefined();
  });

  /**
   * `fetchChatMessages` reads the one `messages` table, scoped by
   * `conversations.type='page' AND contextId = pageId` — the join that
   * replaced `chat_messages.pageId` (epic "Agent-Session Single Source of
   * Truth", Phase 4 / D6). What it must return is the page's ACTIVE,
   * non-streaming rows, oldest-first, each carrying its derived page.
   */
  it('returns the AI_CHAT page\'s active history, oldest first, with the page derived', async () => {
    const owner = await factories.createUser();
    const drive = await factories.createDrive(owner.id);
    const chat = await factories.createPage(drive.id, { type: 'AI_CHAT', title: 'AI parity' });

    await factories.createChatMessage(chat.id, { content: 'oldest', userId: owner.id, createdAt: new Date('2026-01-01T10:00:00Z') });
    await factories.createChatMessage(chat.id, { content: 'newest', userId: owner.id, createdAt: new Date('2026-01-01T11:00:00Z') });
    await factories.createChatMessage(chat.id, { content: 'tombstoned', userId: owner.id, isActive: false, createdAt: new Date('2026-01-01T12:00:00Z') });
    await factories.createChatMessage(chat.id, { content: '', userId: owner.id, status: 'streaming', createdAt: new Date('2026-01-01T13:00:00Z') });

    const payload = await loadPagePayload(credentialActor(owner.id, null), chat.id);

    // The tombstone and the mid-flight placeholder are excluded; what remains
    // is oldest-first.
    expect(payload.context.chatMessages?.map((m) => m.content)).toEqual(['oldest', 'newest']);
    // `pageId` is DERIVED from the conversation now — there is no per-row page
    // column left to read it from.
    expect(payload.context.chatMessages?.every((m) => m.pageId === chat.id)).toBe(true);
  });

  it('leaves out a deleted conversation whose messages are still active', async () => {
    const owner = await factories.createUser();
    const drive = await factories.createDrive(owner.id);
    const chat = await factories.createPage(drive.id, { type: 'AI_CHAT', title: 'AI' });
    await factories.createChatMessage(chat.id, { content: 'kept', userId: owner.id });
    const deleted = await factories.createChatMessage(chat.id, { content: 'deleted with its chat', userId: owner.id });
    await db.update(conversations).set({ isActive: false }).where(eq(conversations.id, deleted.conversationId));

    const payload = await loadPagePayload(credentialActor(owner.id, null), chat.id);

    expect(payload.context.chatMessages?.map((m) => m.content)).toEqual(['kept']);
  });

  it('returns a member their own and shared conversations', async () => {
    const owner = await factories.createUser();
    const member = await factories.createUser();
    const drive = await factories.createDrive(owner.id);
    await factories.createDriveMember(drive.id, member.id);
    const chat = await factories.createPage(drive.id, { type: 'AI_CHAT', title: 'Shared agent' });
    await factories.createChatMessage(chat.id, { content: 'private', userId: owner.id, createdAt: new Date('2026-01-01T10:00:00Z') });
    const shared = await factories.createChatMessage(chat.id, { content: 'shared', userId: owner.id, createdAt: new Date('2026-01-01T11:00:00Z') });
    await db.update(conversations).set({ isShared: true }).where(eq(conversations.id, shared.conversationId));
    await factories.createChatMessage(chat.id, { content: 'own', userId: member.id, createdAt: new Date('2026-01-01T12:00:00Z') });

    const payload = await loadPagePayload(credentialActor(member.id, null), chat.id);

    expect(payload.context.chatMessages?.map((m) => m.content)).toEqual(['shared', 'own']);
  });

  it('returns FILE context with metadata for FILE pages', async () => {
    const owner = await factories.createUser();
    const drive = await factories.createDrive(owner.id);
    const file = await factories.createPage(drive.id, {
      type: 'FILE',
      title: 'cat.png',
      fileSize: 1234,
      mimeType: 'image/png',
      originalFileName: 'cat.png',
    });

    const payload = await loadPagePayload(credentialActor(owner.id, null), file.id);

    expect(payload.context.file?.fileSize).toBe(1234);
    expect(payload.context.file?.mimeType).toBe('image/png');
    expect(payload.context.file?.originalFileName).toBe('cat.png');
  });

  it('throws when the user is not authorized to view the page', async () => {
    const owner = await factories.createUser();
    const stranger = await factories.createUser();
    const drive = await factories.createDrive(owner.id);
    const page = await factories.createPage(drive.id);

    await expect(loadPagePayload(credentialActor(stranger.id, null), page.id)).rejects.toThrow(/not accessible/);
  });

  it('respects expired explicit grants (denies access)', async () => {
    const owner = await factories.createUser();
    const grantee = await factories.createUser();
    const drive = await factories.createDrive(owner.id);
    const page = await factories.createPage(drive.id);
    await factories.createPagePermission(page.id, grantee.id, {
      canView: true,
      expiresAt: new Date(Date.now() - 60_000),
    });

    await expect(loadPagePayload(credentialActor(grantee.id, null), page.id)).rejects.toThrow(/not accessible/);
  });

  it('redacts title and type for breadcrumb ancestors the caller cannot view', async () => {
    // Reproduces the explicit-grant breadcrumb leak: a grantee with access only
    // to a nested page should not learn parent-folder titles they cannot view.
    const owner = await factories.createUser();
    const grantee = await factories.createUser();
    const drive = await factories.createDrive(owner.id);
    const secretFolder = await factories.createPage(drive.id, {
      type: 'FOLDER',
      title: 'Secret Folder',
      position: 0,
    });
    const grantedDoc = await factories.createPage(drive.id, {
      type: 'DOCUMENT',
      title: 'Shared Doc',
      parentId: secretFolder.id,
      position: 1,
    });
    await factories.createPagePermission(grantedDoc.id, grantee.id, {
      canView: true,
      canEdit: false,
      canShare: false,
      canDelete: false,
    });

    const payload = await loadPagePayload(credentialActor(grantee.id, null), grantedDoc.id);

    expect(payload.breadcrumb.map((b) => b.id)).toEqual([secretFolder.id, grantedDoc.id]);
    const ancestor = payload.breadcrumb[0];
    expect(ancestor.id).toBe(secretFolder.id);
    expect(ancestor.title).toBeNull();
    expect(ancestor.type).toBeNull();
    const leaf = payload.breadcrumb[1];
    expect(leaf.title).toBe('Shared Doc');
    expect(leaf.type).toBe(PageType.DOCUMENT);
  });

  it('returns a bounded breadcrumb when the parentId chain contains a cycle', async () => {
    const owner = await factories.createUser();
    const drive = await factories.createDrive(owner.id);
    const a = await factories.createPage(drive.id, { type: 'FOLDER', title: 'A' });
    const b = await factories.createPage(drive.id, { type: 'FOLDER', title: 'B', parentId: a.id });
    // Introduce a cycle: A.parent = B, while B.parent = A.
    await db.update(pages).set({ parentId: b.id }).where(eq(pages.id, a.id));

    // Race the fetcher against a short timeout — if depth is unbounded, the CTE
    // runs until Postgres' internal recursion safeguards trip, which is far
    // slower than a bounded walk.
    const payload = await Promise.race([
      loadPagePayload(credentialActor(owner.id, null), a.id),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('breadcrumb timed out')), 5_000),
      ),
    ]);

    // Unbounded recursion would produce thousands of rows (or time out); the
    // bounded walk tops out at the cap + 1 (seed row + cap recursive steps).
    expect(payload.breadcrumb.length).toBeLessThanOrEqual(256);
    expect(payload.breadcrumb[payload.breadcrumb.length - 1]?.id).toBe(a.id);
  });

  describe('sheets are served from rows, not from pages.content', () => {
    it('materialises an unmigrated sheet and serves the projection', async () => {
      const owner = await factories.createUser();
      const drive = await factories.createDrive(owner.id);
      const sheet = await factories.createPage(drive.id, {
        type: 'SHEET',
        title: 'Orders',
        position: 0,
        content:
          '#%PAGESPACE_SHEETDOC v1\npage_id = "x"\n\n[[sheets]]\nname = "Sheet1"\norder = 0\n\n[sheets.meta]\nrowCount = 5\ncolumnCount = 3\n\n[sheets.cells.A1]\nvalue = "from document"\n',
      });

      const payload = await loadPagePayload(credentialActor(owner.id, null), sheet.id);
      expect(payload.page.content).toContain('from document');
    });

    it('shows a row write that never touched pages.content', async () => {
      // THE failure this cutover exists to close. A form submission wrote to
      // `sheet_rows` while the editor read `pages.content`, so the owner of the
      // sheet could not see the submission — and their next save re-serialised
      // a document that had never contained it.
      const owner = await factories.createUser();
      const drive = await factories.createDrive(owner.id);
      const sheet = await factories.createPage(drive.id, {
        type: 'SHEET',
        title: 'Responses',
        position: 0,
      });

      await setCells({ pageId: sheet.id }, [{ address: 'A1', value: 'submitted' }], {
        userId: owner.id,
      });

      const payload = await loadPagePayload(credentialActor(owner.id, null), sheet.id);
      expect(payload.page.content).toContain('submitted');

      // And the column itself is not what answered.
      const [row] = await db
        .select({ content: pages.content })
        .from(pages)
        .where(eq(pages.id, sheet.id))
        .limit(1);
      expect(row.content).not.toContain('submitted');
    });
  });

  it('grants access to a user with a future-expiring view grant', async () => {
    const owner = await factories.createUser();
    const grantee = await factories.createUser();
    const drive = await factories.createDrive(owner.id);
    const page = await factories.createPage(drive.id, { title: 'Granted Doc' });
    await factories.createPagePermission(page.id, grantee.id, {
      canView: true,
      expiresAt: new Date(Date.now() + 60_000),
    });

    const payload = await loadPagePayload(credentialActor(grantee.id, null), page.id);
    expect(payload.page.id).toBe(page.id);
    expect(payload.page.type).toBe(PageType.DOCUMENT);
  });
});
