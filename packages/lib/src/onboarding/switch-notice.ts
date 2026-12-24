import { db } from '@pagespace/db/db'
import { and, eq, isNull } from '@pagespace/db/operators'
import { users } from '@pagespace/db/schema/auth'

/**
 * The one-time "PageSpace has a new look" card shown after the switch to Imago
 * (IMX-1.8), stored as `users.switchNoticeDismissedAt`.
 *
 * It is for people who knew the old interface: anyone who finished first-run
 * onboarding before the switch. Someone still in onboarding gets the onboarding
 * flow instead, and finishing it settles this notice too (markOnboardingComplete).
 */

/** True while the person has used PageSpace before and has not dismissed the card. */
export async function shouldShowSwitchNotice(userId: string): Promise<boolean> {
  const row = await db.query.users.findFirst({
    where: eq(users.id, userId),
    columns: { onboardingCompletedAt: true, switchNoticeDismissedAt: true },
  });
  // An unresolvable user is shown nothing, as with hasCompletedOnboarding.
  if (!row) return false;
  return row.onboardingCompletedAt !== null && row.switchNoticeDismissedAt === null;
}

/** Record the dismissal. Idempotent: the IS NULL guard keeps the first moment. */
export async function dismissSwitchNotice(userId: string): Promise<void> {
  await db
    .update(users)
    .set({ switchNoticeDismissedAt: new Date() })
    .where(and(eq(users.id, userId), isNull(users.switchNoticeDismissedAt)));
}
