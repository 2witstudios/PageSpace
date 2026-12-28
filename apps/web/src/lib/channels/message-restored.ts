/** `message_restored`: a channel message that an undo or redo brought back or changed. Tabs of an older build ignore it. */
export interface MessageRestoredPayload {
  messageId: string;
  channelId: string;
  /** The thread it is a reply in. */
  parentId: string | null;
}
