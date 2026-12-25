import { GET as getUsage } from '@/app/api/ai/conversations/[conversationId]/usage/route';
import { countRoute } from '@/lib/monitoring/conversation-use';

/** The address before `/api/ai/conversations/[conversationId]/usage`, for tabs that were opened with it. */
export async function GET(request: Request, context: { params: Promise<{ id: string }> }) {
  return countRoute(request, '/api/ai/global/[id]/usage', () =>
    getUsage(request, { params: context.params.then(({ id }) => ({ conversationId: id })) }));
}
