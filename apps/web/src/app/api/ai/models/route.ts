import { buildHostedModelCatalog } from '@/lib/ai/core/model-catalog';
import { DEFAULT_PROVIDER, DEFAULT_MODEL } from '@/lib/ai/core/ai-providers-config';

// Public, curated model families. Deployment credentials and local models are kept out of this payload.
export const dynamic = 'force-dynamic';

export async function GET(): Promise<Response> {
  const providers = buildHostedModelCatalog();
  return Response.json(
    {
      providers,
      // Existing SDKs require strings. An empty pair means no public hosted default.
      defaultProvider: providers.length > 0 ? DEFAULT_PROVIDER : '',
      defaultModel: providers.length > 0 ? DEFAULT_MODEL : '',
    },
    { headers: { 'Cache-Control': 'public, max-age=300, s-maxage=300' } },
  );
}
