import { authenticateSessionRequest, isAuthError } from '@/lib/auth';
import { discoverLmstudioModels } from '@/lib/ai/core/lmstudio-models';

import { canChooseModelProvider } from '@/lib/ai/core/model-choices';

export async function GET(request: Request) {
  const auth = await authenticateSessionRequest(request);
  if (isAuthError(auth)) return auth.error;
  if (!canChooseModelProvider('lmstudio')) {
    return Response.json({ success: false, error: 'Local models are unavailable.', models: {} }, { status: 404 });
  }
  return discoverLmstudioModels(auth.userId);
}
