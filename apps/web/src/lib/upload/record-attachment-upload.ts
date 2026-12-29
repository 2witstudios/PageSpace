import { audit, auditRequest } from '@pagespace/lib/audit/audit-log';
import { getActorInfo, logFileActivity } from '@pagespace/lib/monitoring/activity-logger';
import { attachmentFileDriveId, type AttachmentTarget } from '@pagespace/lib/services/attachment-upload-core';

/** The audit event and activity entry of an attachment just stored. `request` is absent when a job stored it. */
export async function recordAttachmentUpload(input: {
  request?: Request;
  userId: string;
  target: AttachmentTarget;
  contentHash: string;
  fileName: string;
  mimeType: string;
  fileSize: number;
}): Promise<void> {
  const { request, userId, target, contentHash } = input;
  const event = {
    eventType: 'data.write' as const,
    userId,
    resourceType: target.type === 'page' ? 'channel_upload' : 'dm_upload',
    resourceId: contentHash,
    details: { targetId: target.type === 'page' ? target.pageId : target.conversationId },
  };
  if (request) auditRequest(request, event);
  else audit(event);

  const actorInfo = await getActorInfo(userId);
  logFileActivity(
    userId,
    'upload',
    {
      fileId: contentHash,
      fileName: input.fileName,
      fileType: input.mimeType,
      fileSize: input.fileSize,
      driveId: attachmentFileDriveId(target),
      pageId: target.type === 'page' ? target.pageId : undefined,
    },
    actorInfo,
  );
}
