import type { PendingStream } from '@/stores/usePendingStreamsStore';

interface ChannelStreamsState {
  getRemotePageStreams: (channelId: string) => PendingStream[];
}

/**
 * The remote streams of one conversation on its page's channel. Streams whose
 * `conversationId` doesn't match are dropped — concurrent streams in other
 * conversations on the same channel must not render here.
 */
export const selectChannelRemoteStreams = (
  state: ChannelStreamsState,
  { pageId, conversationId }: { pageId: string; conversationId: string | null },
): PendingStream[] =>
  conversationId === null
    ? []
    : state.getRemotePageStreams(pageId).filter((s) => s.conversationId === conversationId);
