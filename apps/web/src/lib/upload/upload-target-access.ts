import { db } from '@pagespace/db/db';
import { and, eq, or } from '@pagespace/db/operators';
import { pages } from '@pagespace/db/schema/core';
import { dmConversations } from '@pagespace/db/schema/social';
import type { PendingUploadTarget } from '@pagespace/db/schema/storage';
import { isEmailVerified } from '@pagespace/lib/auth/verification-utils';
import { getAppDriveAccessLevel } from '@pagespace/lib/permissions/app-permissions';
import type { AccessActor } from '@pagespace/lib/permissions/access-actor';
import { canUserEditPage, getUserDrivePermissions } from '@pagespace/lib/permissions/permissions';

export type UploadTargetAccess = { ok: true } | { ok: false; error: string };

const denied = (error: string): UploadTargetAccess => ({ ok: false, error });

/** The folder an upload goes into still exists, in the drive it was started for. */
export async function isUsableParent(parentId: string | null, driveId: string): Promise<boolean> {
  if (!parentId) return true;
  const parent = await db.query.pages.findFirst({ where: eq(pages.id, parentId), columns: { driveId: true, isTrashed: true } });
  return parent !== undefined && parent.driveId === driveId && !parent.isTrashed;
}

/**
 * Whether `actor` may still put a file where a multipart upload is going. Hours
 * can pass between its start and its end, so this is asked again at finish and
 * at finalization. A drive-scoped token is its own drive member: its role
 * decides, not its owner's. A check that could not be made throws: saying no
 * would throw the finished upload away.
 */
export async function checkUploadTargetAccess(
  actor: AccessActor,
  target: PendingUploadTarget,
  scopedTokenId: string | null,
): Promise<UploadTargetAccess> {
  switch (target.type) {
    case 'drive': {
      const access = scopedTokenId
        ? await getAppDriveAccessLevel(actor, scopedTokenId, target.driveId, { throwOnError: true })
        : await getUserDrivePermissions(actor, target.driveId, { throwOnError: true });
      if (!access?.canEdit) return denied('You no longer have permission to upload to this drive');
      if (!(await isUsableParent(target.parentId, target.driveId))) return denied('The folder this file was going into no longer exists');
      return { ok: true };
    }
    case 'page': {
      const channel = await db.query.pages.findFirst({ where: eq(pages.id, target.pageId), columns: { type: true, driveId: true } });
      if (channel?.type !== 'CHANNEL' || channel.driveId !== target.driveId) return denied('This channel no longer exists');
      return (await canUserEditPage(actor, target.pageId, { throwOnError: true })) ? { ok: true } : denied('You no longer have permission to upload files in this channel');
    }
    case 'conversation': {
      const conversation = await db.query.dmConversations.findFirst({
        where: and(
          eq(dmConversations.id, target.conversationId),
          or(eq(dmConversations.participant1Id, actor.userId), eq(dmConversations.participant2Id, actor.userId)),
        ),
        columns: { id: true },
      });
      if (!conversation || !(await isEmailVerified(actor.userId))) return denied('You can no longer upload files to this conversation');
      return { ok: true };
    }
  }
}
