import { withAllDrives } from '@/imago/ui/frame/drives/section-scope';
import { redirect } from '@/imago/routing/redirect';
import { getHomeDrive } from '@pagespace/lib/services/drive-service';
import { provisionHomeDriveIfNeeded } from '@pagespace/lib/onboarding/home-drive';
import { INVITE_ERROR_PARAM, withInviteError } from '@/lib/auth/invite-error';
import { keepSignInMarker } from '@/imago/lib/auth/sign-in-marker';
import { getViewer } from '@/imago/lib/auth/get-viewer';

// Bare /d has no stage of its own: chat replaces Home (D3), so it opens Chat
// with All drives selected.
//
// A viewer with no Home drive (a session from before Home, or one a device
// token refreshed: every sign-in route provisions Home, a refresh does not)
// gets it here the way sign-in would give it, idempotently and race-safe. A
// failure to provision lands on the error page, which cannot loop.
//
// Sign-in sends the reason an invite could not be used here; it goes along, for the banner to show.
export default async function ImagoIndex({ searchParams }: {
  readonly searchParams: Promise<Record<string, string | string[] | undefined>>;
}): Promise<never> {
  const viewer = await getViewer();
  const home = await getHomeDrive(viewer.userId);
  const homeId = home?.id ?? (await provisionHomeDriveIfNeeded(viewer.userId)).driveId;
  const query = await searchParams;
  const reason = query[INVITE_ERROR_PARAM];
  const chat = withAllDrives(`/${encodeURIComponent(homeId)}`, true);
  redirect(keepSignInMarker(withInviteError(chat, typeof reason === 'string' ? reason : null), query));
}
