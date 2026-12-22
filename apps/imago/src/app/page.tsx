import { withAllDrives } from '@/ui/frame/drives/section-scope';
import { redirect } from 'next/navigation';
import { getHomeDrive } from '@pagespace/lib/services/drive-service';
import { provisionHomeDriveIfNeeded } from '@pagespace/lib/onboarding/home-drive';
import { hasLiveImagoAgent, provisionImagoAgents } from '@pagespace/lib/agents/provision-imago-agents';
import { loggers } from '@pagespace/lib/logging/logger-config';
import { getViewer } from '@/lib/auth/get-viewer';

// Bare /imago has no stage of its own: chat replaces Home (D3), so it opens
// Chat with All drives selected. A relative redirect gets the /imago basePath
// from Next.
//
// It never sends anyone to classic. A viewer with no Home drive (a session
// from before Home, or one a device token refreshed: every sign-in route
// provisions Home, a refresh does not) gets it here the way sign-in would
// give it, idempotently and race-safe. Bouncing them to /dashboard instead
// would loop the day /dashboard redirects to /imago; a failure to provision
// lands on imago's error page, which cannot loop either.
//
// The same sessions can have a Home drive but no Imago in it, and then the chat
// has no agent to open. That is repaired here too, but as at sign-in a failure
// never keeps anyone out of their Home.
const ensureImago = async (userId: string): Promise<void> => {
  try {
    if (!(await hasLiveImagoAgent(userId))) await provisionImagoAgents(userId);
  } catch (error) {
    loggers.ai.error('Imago agents: provisioning on landing failed', error as Error, { userId });
  }
};

export default async function ImagoIndex(): Promise<never> {
  const viewer = await getViewer();
  const home = await getHomeDrive(viewer.userId);
  if (home) await ensureImago(viewer.userId);
  const homeId = home?.id ?? (await provisionHomeDriveIfNeeded(viewer.userId)).driveId;
  redirect(withAllDrives(`/${encodeURIComponent(homeId)}`, true));
}
