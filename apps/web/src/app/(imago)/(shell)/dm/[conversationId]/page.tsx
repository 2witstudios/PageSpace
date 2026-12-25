import { getViewer } from '@/imago/lib/auth/get-viewer';
import DM from '@/components/screens/dashboard/dms/[conversationId]/page';
import { RetainedSurface } from '@/imago/retained-adapters/retained-provider';
import { ConversationObject } from '@/imago/ui/messages/conversation-object/conversation-object';

export default async function Page({ params }: { readonly params: Promise<{ conversationId: string }> }) {
  await getViewer();
  const { conversationId } = await params;
  return (
    <ConversationObject conversationId={conversationId}>
      <RetainedSurface>
        <DM />
      </RetainedSurface>
    </ConversationObject>
  );
}
