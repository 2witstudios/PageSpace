import { NextResponse } from 'next/server';
import { isAuthError } from '@/lib/auth';
import { describeMultipartUpload } from '@/lib/upload/multipart-service';
import { authenticateUploader, loadOwnUpload, respond } from '@/lib/upload/multipart-routes';

/** How the caller's upload is doing: uploading, verifying, done (with its page or file) or failed. */
export async function GET(request: Request) {
  const auth = await authenticateUploader(request, 'read');
  if (isAuthError(auth)) return auth.error;
  const jobId = new URL(request.url).searchParams.get('jobId');
  if (!jobId) return NextResponse.json({ error: 'Missing jobId' }, { status: 400 });
  const owned = await loadOwnUpload(auth, jobId);
  if (!owned.ok) return owned.response;
  return respond(await describeMultipartUpload(owned.upload, auth));
}
