import { cancelUpload } from '@/lib/upload/multipart-service';
import { jobSchema, resolveOwnUpload, respond } from '@/lib/upload/multipart-routes';

/** Drop the caller's upload and the parts it sent. */
export async function POST(request: Request) {
  const resolved = await resolveOwnUpload(request, jobSchema);
  if (!resolved.ok) return resolved.response;
  return respond(await cancelUpload({ request, upload: resolved.upload }));
}
