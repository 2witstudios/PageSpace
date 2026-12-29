import { signMultipartParts } from '@/lib/upload/multipart-service';
import { partsSchema, resolveOwnUpload, respond } from '@/lib/upload/multipart-routes';

/** Signed URLs for some parts of the caller's upload, and which parts storage already has. */
export async function POST(request: Request) {
  const resolved = await resolveOwnUpload(request, partsSchema);
  if (!resolved.ok) return resolved.response;
  const { upload, body } = resolved;
  return respond(await signMultipartParts({ upload, partNumbers: body.partNumbers, includeReceived: body.includeReceived ?? false }));
}
