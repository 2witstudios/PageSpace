import { actorFromAuth } from '@/lib/auth/request-actor';
import { finishMultipartUpload } from '@/lib/upload/multipart-service';
import { finishSchema, resolveOwnUpload, respond, scopedTokenIdOf } from '@/lib/upload/multipart-routes';

/** Every part is in: join them and queue the check. The page or attachment appears once it passes. */
export async function POST(request: Request) {
  const resolved = await resolveOwnUpload(request, finishSchema);
  if (!resolved.ok) return resolved.response;
  const { auth, upload, body } = resolved;
  return respond(await finishMultipartUpload({ request, actor: actorFromAuth(auth), upload, scopedTokenId: scopedTokenIdOf(auth), proof: body.proof }));
}
