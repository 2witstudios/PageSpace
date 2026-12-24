import { db } from '@pagespace/db/db'
import { eq } from '@pagespace/db/operators'
import { users } from '@pagespace/db/schema/auth'
import { getHomeDrive } from '../services/drive-service'
import { ensureHowToBuildPage } from './how-to-build-page'

/**
 * Give someone their first run again: not onboarded, not started. Everything they made
 * stays, the earlier first conversation included. Their Home gets the "How to build here"
 * page if it has none, as a new account's does. Returns false for an unknown person.
 */
export async function restartOnboarding(userId: string): Promise<boolean> {
  const home = await getHomeDrive(userId)
  return db.transaction(async (tx) => {
    const restarted = await tx
      .update(users)
      .set({ onboardingCompletedAt: null, onboardingConversationId: null })
      .where(eq(users.id, userId))
      .returning({ id: users.id })
    if (restarted.length === 0) return false
    if (home) await ensureHowToBuildPage(home.id, tx)
    return true
  })
}
