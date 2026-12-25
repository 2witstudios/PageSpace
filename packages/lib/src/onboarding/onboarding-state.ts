import { db } from '@pagespace/db/db'
import { and, eq, isNull } from '@pagespace/db/operators'
import { users } from '@pagespace/db/schema/auth'
import { conversations } from '@pagespace/db/schema/conversations'
import { pages } from '@pagespace/db/schema/core'
import { userBuiltinAgents } from '@pagespace/db/schema/user-builtin-agents'
import { neverMoved } from '../agents/conversation-moves'

/**
 * First-run onboarding state: started (which conversation is the person's first,
 * `users.onboardingConversationId`) and, separately, finished or skipped.
 *
 * The stored value is `users.onboardingCompletedAt` — a nullable high-water
 * mark, the same shape as `starterSkillsInstalledAt`. A timestamp (rather than a
 * boolean) records WHEN, which is what makes the release backfill legible after
 * the fact: every pre-existing user carries one identical stamp.
 *
 * Read completion through these helpers rather than testing the column for null
 * at call sites. `NULL` alone does not mean "show onboarding" — it means "no
 * completion recorded", which before the backfill runs is also true of every
 * user who predates the feature. See
 * scripts/backfill-onboarding-completed.ts.
 */

/**
 * Record that the user finished or dismissed onboarding.
 *
 * Idempotent by construction: the `IS NULL` guard means a second call is a
 * no-op rather than moving the timestamp, so the recorded moment is always the
 * FIRST completion. Dismissing counts — a user who skips has decided, and
 * re-showing the flow would override that decision.
 */
export async function markOnboardingComplete(userId: string): Promise<void> {
  // Someone onboarding now never knew the old interface, so the one-time switch
  // notice (switch-notice.ts) is settled in the same write.
  const now = new Date();
  await db
    .update(users)
    .set({ onboardingCompletedAt: now, switchNoticeDismissedAt: now })
    .where(and(eq(users.id, userId), isNull(users.onboardingCompletedAt)));
}

type Executor = Pick<typeof db, 'select'>

/**
 * Whether `conversationId` is a live conversation this person owns with their own
 * Imago. The one rule for what may be a first conversation, and for whether a
 * recorded one still counts (it stops when it is deleted, or Imago's page is). An older
 * chat that was moved to Imago is not one.
 */
async function isOwnImagoConversation(executor: Executor, userId: string, conversationId: string): Promise<boolean> {
  const [row] = await executor
    .select({ id: conversations.id })
    .from(conversations)
    .innerJoin(userBuiltinAgents, eq(userBuiltinAgents.pageId, conversations.contextId))
    .innerJoin(pages, eq(pages.id, userBuiltinAgents.pageId))
    .where(and(
      eq(conversations.id, conversationId),
      eq(conversations.userId, userId),
      eq(conversations.type, 'page'),
      eq(conversations.isActive, true),
      eq(userBuiltinAgents.userId, userId),
      eq(userBuiltinAgents.key, 'imago'),
      eq(pages.isTrashed, false),
      neverMoved(conversations.id),
    ))
    .limit(1)
  return row !== undefined
}

export interface OnboardingState {
  completed: boolean
  /** Their first conversation, while it can still be opened. */
  conversationId: string | null
}

/** Whether the person has onboarded, and the first conversation to return them to. */
export async function getOnboardingState(userId: string): Promise<OnboardingState> {
  const row = await db.query.users.findFirst({
    where: eq(users.id, userId),
    columns: { onboardingCompletedAt: true, onboardingConversationId: true },
  })
  // Reported as completed: the caller is deciding whether to show onboarding, and the
  // safe answer for an unresolvable user is to show nothing.
  if (!row) return { completed: true, conversationId: null }
  const recorded = row.onboardingConversationId
  const live = recorded !== null && (await isOwnImagoConversation(db, userId, recorded))
  return { completed: row.onboardingCompletedAt !== null, conversationId: live ? recorded : null }
}

export type StartOnboardingResult =
  /** `conversationId` is their first conversation: the one asked for, or an earlier start's. */
  | { status: 'started'; conversationId: string }
  | { status: 'already_completed' }
  /** Not a live conversation of theirs with their own Imago. */
  | { status: 'not_eligible' }

/**
 * Record which conversation is the person's first. Once: the user row is locked, so
 * when two tabs start together the second gets the first one's conversation back.
 * Only a recorded conversation that no longer exists is replaced.
 */
export async function startOnboarding(userId: string, conversationId: string): Promise<StartOnboardingResult> {
  return db.transaction(async (tx) => {
    const [user] = await tx
      .select({ completedAt: users.onboardingCompletedAt, recorded: users.onboardingConversationId })
      .from(users)
      .where(eq(users.id, userId))
      .for('update')
    if (!user || user.completedAt !== null) return { status: 'already_completed' }
    if (user.recorded !== null && (await isOwnImagoConversation(tx, userId, user.recorded))) {
      return { status: 'started', conversationId: user.recorded }
    }
    if (!(await isOwnImagoConversation(tx, userId, conversationId))) return { status: 'not_eligible' }
    await tx.update(users).set({ onboardingConversationId: conversationId }).where(eq(users.id, userId))
    return { status: 'started', conversationId }
  })
}

/**
 * Whether a turn in `conversationId` belongs to this person's first conversation:
 * recorded as such, and onboarding not finished. Pure, over a user row the caller
 * already loaded; the caller also checks the turn is on the person's own Imago.
 */
export function isFirstConversation(
  user: { onboardingCompletedAt: Date | null; onboardingConversationId: string | null } | undefined,
  conversationId: string,
): boolean {
  return user !== undefined && user.onboardingCompletedAt === null && user.onboardingConversationId === conversationId
}
