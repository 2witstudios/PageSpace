import { imagoExcludedDriveIds } from '@pagespace/lib/agents/imago-reach';
import type { AuthResult } from '@/lib/auth';
import type { ContextRef } from '@/lib/ai/shared/buildContextRef';
import type { LocationContext } from '@/lib/ai/shared/chat-types';
import { resolveRequestContext, type AccessDeniedDetails, type DriveAccessDeniedDetails } from './resolve-request-context';

/**
 * Where the person is, as a message to the global assistant counts it: the place their client names, checked against
 * what they may open, or nowhere when it is in a drive they keep the assistant out of. The drive in it is the one the
 * message is charged to, so whatever names or spends that source must ask here too. `requestedLocation` is the place
 * before that last step, for telling the assistant what it is kept out of.
 */
export async function resolveAssistantLocation(
  auth: AuthResult & { userId: string },
  contextRef: ContextRef | undefined,
  onAccessDenied?: (details: AccessDeniedDetails | DriveAccessDeniedDetails) => void,
): Promise<{ location: LocationContext | null; requestedLocation: LocationContext | null; excludedDriveIds: Set<string> }> {
  const excludedDriveIds = await imagoExcludedDriveIds(auth.userId);
  const requestedLocation = contextRef ? await resolveRequestContext(auth, contextRef, onAccessDenied) : null;
  const location = requestedLocation?.currentDrive && excludedDriveIds.has(requestedLocation.currentDrive.id) ? null : requestedLocation;
  return { location, requestedLocation, excludedDriveIds };
}
