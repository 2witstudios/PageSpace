import { withAllDrives } from '@/imago/ui/frame/drives/section-scope';
import { redirect } from '@/imago/routing/redirect';
import { getHomeDrive } from '@pagespace/lib/services/drive-service';
import { provisionHomeDriveIfNeeded } from '@pagespace/lib/onboarding/home-drive';
import { getViewer } from '@/imago/lib/auth/get-viewer';

// Bare /imago has no stage of its own: chat replaces Home (D3), so it opens
// Chat with All drives selected. The routing redirect adds the /imago mount point.
//
// It never sends anyone to classic. A viewer with no Home drive (a session
// from before Home, or one a device token refreshed: every sign-in route
// provisions Home, a refresh does not) gets it here the way sign-in would
// give it, idempotently and race-safe. Bouncing them to /dashboard instead
// would loop the day /dashboard redirects to /imago; a failure to provision
// lands on imago's error page, which cannot loop either.
export default async function ImagoIndex(): Promise<never> {
  const viewer = await getViewer();
  const home = await getHomeDrive(viewer.userId);
  const homeId = home?.id ?? (await provisionHomeDriveIfNeeded(viewer.userId)).driveId;
  redirect(withAllDrives(`/${encodeURIComponent(homeId)}`, true));
}
