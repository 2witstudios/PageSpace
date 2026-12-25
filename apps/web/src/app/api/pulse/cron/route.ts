import { NextResponse } from 'next/server';
import { generateText } from 'ai';
import { createAIProvider, isProviderError } from '@/lib/ai/core/provider-factory';
import { buildTimestampSystemPrompt, getUserTimeOfDay, getStartOfTodayInTimezone, normalizeTimezone, formatDateInTimezone } from '@/lib/ai/core/timestamp-utils';
import { BACKGROUND_LIGHT_PROVIDER, BACKGROUND_LIGHT_MODEL } from '@/lib/ai/core/ai-providers-config';
import { db } from '@pagespace/db/db'
import { eq, and, or, lt, gte, ne, desc, inArray, isNull, isNotNull, sql } from '@pagespace/db/operators'
import { users } from '@pagespace/db/schema/auth'
import { decryptField, decryptFieldValuesOnce } from '@pagespace/lib/encryption/field-crypto'
import { sessions } from '@pagespace/db/schema/sessions'
import { pages, drives, userMentions } from '@pagespace/db/schema/core'
import { conversations, messages } from '@pagespace/db/schema/conversations'
import { activityLogs } from '@pagespace/db/schema/monitoring'
import { driveMembers, pagePermissions } from '@pagespace/db/schema/members'
import { taskItems } from '@pagespace/db/schema/tasks'
import { directMessages, dmConversations } from '@pagespace/db/schema/social'
import { pulseSummaries } from '@pagespace/db/schema/dashboard';
import { userAutomationPreferences } from '@pagespace/db/schema/automation-preferences';
import { filterPulseEligible } from '@pagespace/lib/billing/automation-preferences';
import { readReusablePulseSummaries, REUSABLE_SUMMARY } from '../source-admission';
import { fetchCalendarContext, pulseSourceOrgIds } from '../calendar-context';
import {
  groupActivitiesForDiff,
  type ActivityForDiff,
  type ActivityDiffGroup,
  type StackedDiff,
} from '@pagespace/lib/content/activity-diff-utils';
import { resolveStackedVersionContent } from '@pagespace/lib/content/version-resolver';
import {
  generateDiffsWithinBudget,
  calculateDiffBudget,
  type DiffRequest,
} from '@pagespace/lib/content/diff-generator';
import { readPageContent } from '@pagespace/lib/services/page-content-store';
import { accessiblePageIds } from '@pagespace/lib/permissions/accessible-page-ids';
import { getMemberDriveIds } from '@pagespace/lib/permissions/member-drives';
import { scopeReadableByModel } from '@/lib/ai/core/org-model-policy';
import { loggers } from '@pagespace/lib/logging/logger-config';
import { AIMonitoring, discardUsageOutcome, extractOpenRouterCostDollars, extractOpenRouterGenerationIds } from '@pagespace/lib/monitoring/ai-monitoring';
import { canConsumeAI } from '@pagespace/lib/billing/credit-gate';
import { PERSONAL_SPEND } from '@pagespace/lib/billing/spend-target';
import { releaseHold } from '@pagespace/lib/billing/credit-consume';
import { toPersonalSubscriptionTier } from '@pagespace/lib/billing/subscription-tiers';
import { validateSignedCronRequest } from '@/lib/auth/cron-auth';
import { PULSE_SYSTEM_PROMPT } from '../pulse-prompt';
import { modelContextName } from '@/lib/ai/core/model-context-name';
import { errorLogFields } from '@pagespace/lib/logging/error-cause';
import { HELD_DRIVES, automationActor } from '@pagespace/lib/permissions/access-actor';
import { accessibleConversations } from '@pagespace/lib/permissions/accessible-conversations';

export async function POST(req: Request) {
  const authError = validateSignedCronRequest(req);
  if (authError) {
    return authError;
  }

  try {
    const now = new Date();
    const sixHoursAgo = new Date(now.getTime() - 6 * 60 * 60 * 1000);
    const twelveHoursAgo = new Date(now.getTime() - 12 * 60 * 60 * 1000);

    // Find active users (users with a session activity in the last 12 hours)
    // This targets users who are likely to see the summary soon
    const activeSessionUsers = await db
      .select({ userId: sessions.userId })
      .from(sessions)
      .where(
        and(
          eq(sessions.type, 'user'),
          isNull(sessions.revokedAt),
          gte(sessions.lastUsedAt, twelveHoursAgo)
        )
      )
      .groupBy(sessions.userId);

    const activeUserIds = activeSessionUsers.map(s => s.userId);

    if (activeUserIds.length === 0) {
      loggers.api.info('Pulse cron: No active users found');
      return NextResponse.json({ message: 'No active users', generated: 0 });
    }

    // Check which users need a new summary (no summary in last 6 hours)
    const usersWithRecentSummaries = await db
      .select({ userId: pulseSummaries.userId })
      .from(pulseSummaries)
      .where(
        and(
          inArray(pulseSummaries.userId, activeUserIds),
          gte(pulseSummaries.generatedAt, sixHoursAgo)
        )
      )
      .groupBy(pulseSummaries.userId);

    const usersWithRecentSummaryIds = new Set(usersWithRecentSummaries.map(u => u.userId));
    const candidateUserIds = activeUserIds.filter(id => !usersWithRecentSummaryIds.has(id));

    // Respect each user's Pulse on/off toggle (opt-out: no row ⇒ enabled). Drop users
    // who switched off automatic Pulse so we never spend their credits on it.
    const pulsePrefs = candidateUserIds.length > 0
      ? await db
          .select({ userId: userAutomationPreferences.userId, pulseEnabled: userAutomationPreferences.pulseEnabled })
          .from(userAutomationPreferences)
          .where(inArray(userAutomationPreferences.userId, candidateUserIds))
      : [];
    const usersNeedingSummary = filterPulseEligible(candidateUserIds, pulsePrefs);

    if (usersNeedingSummary.length === 0) {
      loggers.api.info('Pulse cron: All active users have recent summaries');
      return NextResponse.json({ message: 'All users up to date', generated: 0 });
    }

    loggers.api.info(`Pulse cron: Generating summaries for ${usersNeedingSummary.length} users`);

    let generated = 0;
    let skipped = 0;
    const errors: string[] = [];

    // Generate summaries for each user (with rate limiting)
    for (const userId of usersNeedingSummary) {
      try {
        const didGenerate = await generatePulseForUser(userId, now);
        if (didGenerate) generated++;
        else skipped++;

        // Add a small delay between users to avoid overwhelming the AI provider
        if (usersNeedingSummary.length > 1) {
          await new Promise(resolve => setTimeout(resolve, 500));
        }
      } catch (error) {
        const errorMsg = error instanceof Error ? error.message : String(error);
        loggers.api.error(`Pulse cron: Failed for user ${userId}`, errorLogFields(error));
        errors.push(`${userId}: ${errorMsg}`);
      }
    }

    loggers.api.info(
      `Pulse cron: Complete. Generated ${generated}/${usersNeedingSummary.length} summaries (${skipped} skipped by credit gate)`,
    );

    return NextResponse.json({
      message: 'Pulse generation complete',
      generated,
      skipped,
      total: usersNeedingSummary.length,
      errors: errors.length > 0 ? errors : undefined,
    });

  } catch (error) {
    loggers.api.error('Pulse cron error:', error as Error);
    return NextResponse.json({ error: 'Cron job failed' }, { status: 500 });
  }
}

/**
 * Generate and persist one user's pulse summary. Returns true if a summary was
 * generated, false if the user was skipped by the credit gate (out of credits / over
 * the in-flight cap). Throws on real failures so the caller records them.
 */
async function generatePulseForUser(userId: string, now: Date): Promise<boolean> {
  // Get user info
  const [user] = await db.select().from(users).where(eq(users.id, userId));
  if (!user) throw new Error('User not found');

  // Prepaid credit gate — the cron path bills through the SAME pipeline as the
  // on-demand route, so background generation can't spend uncapped. Denied users
  // (out of credits / over the in-flight cap) are simply skipped this run; the
  // reservation is released on any pre-settle exit and settled by trackUsage on
  // success. Gated up front so we don't do the heavy context-gathering for a user
  // we won't bill.
  // skipDailyCap: this is a system-scheduled once-per-tick summary, not interactive
  // user fan-out, so the per-user/day runaway backstop doesn't apply (it would block a
  // legitimate scheduled summary once a heavy user hit their interactive ceiling). The
  // credit balance still gates it. No maxInFlight: the cron runs one generation per user
  // per tick, so there is no concurrency to bound.
  const gate = await canConsumeAI(userId, toPersonalSubscriptionTier(user.subscriptionTier), {
    // Pulse summarizes the person's own workspace and is not a drive session, so it
    // spends their personal credits (SPEND-8).
    spend: PERSONAL_SPEND,
    skipDailyCap: true,
  });
  if (!gate.allowed) {
    loggers.api.info('Pulse cron: skipped user (credit gate denied)', {
      userId,
      reason: gate.reason,
    });
    return false;
  }

  // The gate's reservation is owned here until trackUsage settles it (handoff). The
  // finally releases it on ANY pre-settle exit — including a throw from the context
  // gathering below — so a transient failure can't leave the hold sitting until TTL,
  // mirroring the on-demand /api/pulse/generate route.
  const holdId = gate.holdId;
  let holdHandedOff = false;
  try {
    await buildAndPersistPulse(user, now, { holdId, walletId: gate.walletId }, () => {
      holdHandedOff = true;
    });
    return true;
  } finally {
    if (holdId && !holdHandedOff) void releaseHold(holdId).catch(() => {});
  }
}

/**
 * Build the workspace context, generate the summary, bill it, and persist it. The
 * reservation `holdId` is handed to trackUsage on success (call `markHandedOff` so the
 * caller's finally won't double-release); any throw before that leaves the caller to
 * release the hold.
 */
async function buildAndPersistPulse(
  user: typeof users.$inferSelect,
  now: Date,
  reservation: { holdId: string | undefined; walletId: string | undefined },
  markHandedOff: () => void,
): Promise<void> {
  const { holdId, walletId } = reservation;
  const userId = user.id;
  // The scheduled pulse runs for the user with no one signing in (D-OW-34): org sign-in policy does not apply.
  const actor = automationActor(userId, 'pulse-cron', HELD_DRIVES);
  // Decrypt PII at the edge so the pulse prompt addresses the user in plaintext.
  const userNamePlain = await decryptField(user.name);
  const userEmailPlain = await decryptField(user.email);
  const userName = userNamePlain || userEmailPlain?.split('@')[0] || 'there';
  // Use stored timezone or default to UTC
  const userTimezone = normalizeTimezone(user.timezone);

  // Time windows - use user's timezone for "today" calculations
  const twentyFourHoursAgo = new Date(now.getTime() - 24 * 60 * 60 * 1000);
  const fortyEightHoursAgo = new Date(now.getTime() - 48 * 60 * 60 * 1000);
  const startOfToday = getStartOfTodayInTimezone(userTimezone);

  // Get user's drives, and the pages the user is actually permitted to view
  // (owner | drive-admin | explicit page permission | default member read).
  // Drive membership alone does NOT grant access to every page in a drive, so
  // Pulse must scope all page content, diffs, and per-page activity to this
  // set or it leaks restricted pages. Task scoping below reuses the same set
  // rather than a driveId-based filter: it already covers owner access (no
  // accepted drive_members row required — that row is only lazily backfilled
  // on first drive access) and explicit page-level grants with no drive
  // membership at all, and excludes trashed pages and pages in trashed drives.
  const [userDrives, allAccessiblePages] = await Promise.all([
    // Owned or joined (org-aware; page-level access does not count)
    getMemberDriveIds(actor, { includeTrashed: true }),
    accessiblePageIds(actor),
  ]);
  // POL-8: the digest's model reads only drives (and pages in drives) whose org allows it.
  const { driveIds, pageIds: accessiblePagesList } = await scopeReadableByModel(
    { provider: BACKGROUND_LIGHT_PROVIDER, modelId: BACKGROUND_LIGHT_MODEL },
    { driveIds: userDrives, pageIds: allAccessiblePages },
  );
  const accessiblePages = new Set(accessiblePagesList);

  // ========================================
  // 1. WORKSPACE CONTEXT - Drives and team members
  // ========================================
  const driveDetails = driveIds.length > 0 ? await db
    .select({
      id: drives.id,
      name: drives.name,
      description: drives.drivePrompt,
    })
    .from(drives)
    .where(and(
      inArray(drives.id, driveIds),
      eq(drives.isTrashed, false)
    )) : [];

  // Get team members for each drive
  const teamMembersRaw = driveIds.length > 0 ? await db
    .select({
      driveId: driveMembers.driveId,
      userName: users.name,
      userEmail: users.email,
      userAccountType: users.accountType,
    })
    .from(driveMembers)
    .leftJoin(users, eq(users.id, driveMembers.userId))
    .where(and(
      inArray(driveMembers.driveId, driveIds),
      ne(driveMembers.userId, userId),
      isNotNull(driveMembers.acceptedAt),
      ne(driveMembers.role, 'GUEST')
    )) : [];
  // Decrypt PII at the edge so the team roster in the prompt is plaintext —
  // batched once per unique stored value (the same user repeats across
  // drives with the same ciphertext), not once per row.
  const lookupTeamPii = await decryptFieldValuesOnce(
    teamMembersRaw.flatMap((m) => [m.userName, m.userEmail])
  );
  const teamMembers = teamMembersRaw.map((m) => ({
    ...m,
    userName: lookupTeamPii(m.userName),
    userEmail: lookupTeamPii(m.userEmail),
  }));

  const teamByDrive = teamMembers.reduce((acc, m) => {
    if (!acc[m.driveId]) acc[m.driveId] = [];
    // Names entering the prompt: an agent is labelled (Agent Signup Phase 2c).
    acc[m.driveId].push(modelContextName(m.userName || m.userEmail?.split('@')[0] || 'Unknown', m.userAccountType));
    return acc;
  }, {} as Record<string, string[]>);

  // ========================================
  // 2. ACTIVITY WITH CONTENT DIFFS - The key improvement!
  // ========================================
  const rawActivity = driveIds.length > 0 ? await db
    .select({
      id: activityLogs.id,
      actorId: activityLogs.userId,
      actorName: activityLogs.actorDisplayName,
      actorEmail: activityLogs.actorEmail,
      operation: activityLogs.operation,
      resourceType: activityLogs.resourceType,
      resourceId: activityLogs.resourceId,
      pageId: activityLogs.pageId,
      resourceTitle: activityLogs.resourceTitle,
      driveId: activityLogs.driveId,
      timestamp: activityLogs.timestamp,
      changeGroupId: activityLogs.changeGroupId,
      aiConversationId: activityLogs.aiConversationId,
      isAiGenerated: activityLogs.isAiGenerated,
      contentRef: activityLogs.contentRef,
      contentSnapshot: activityLogs.contentSnapshot,
      // Live account type of the actor; null once the actor is erased.
      actorAccountType: users.accountType,
    })
    .from(activityLogs)
    .leftJoin(users, eq(users.id, activityLogs.userId))
    .where(
      and(
        inArray(activityLogs.driveId, driveIds),
        ne(activityLogs.userId, userId), // Only others' activity for diffs
        gte(activityLogs.timestamp, fortyEightHoursAgo)
      )
    )
    .orderBy(desc(activityLogs.timestamp))
    .limit(100) : [];

  // ========================================
  // 3. GENERATE ACTUAL CONTENT DIFFS
  // ========================================
  const pageActivities = rawActivity.filter(
    a => a.pageId &&
         accessiblePages.has(a.pageId) &&
         a.driveId &&
         a.resourceType === 'page' &&
         (a.operation === 'update' || a.operation === 'create') &&
         (a.contentRef || a.contentSnapshot)
  );

  const activitiesForDiff: (ActivityForDiff & { driveId: string })[] = [];
  const activityContentRefs = new Map<string, string>();

  for (const activity of pageActivities) {
    if (!activity.driveId) continue;

    if (activity.contentRef) {
      activityContentRefs.set(activity.id, activity.contentRef);
    }

    activitiesForDiff.push({
      id: activity.id,
      timestamp: activity.timestamp,
      pageId: activity.pageId,
      resourceTitle: activity.resourceTitle,
      changeGroupId: activity.changeGroupId,
      aiConversationId: activity.aiConversationId,
      isAiGenerated: activity.isAiGenerated,
      actorEmail: activity.actorEmail,
      actorDisplayName: modelContextName(activity.actorName, activity.actorAccountType),
      content: activity.contentSnapshot ?? null,
      driveId: activity.driveId,
    });
  }

  // Group activities to collapse autosaves
  const diffGroups = groupActivitiesForDiff(activitiesForDiff);

  // Resolve before/after content from page versions
  const groupsWithChangeGroupId = diffGroups.filter(
    (g: ActivityDiffGroup) => g.last.changeGroupId && g.last.pageId
  );

  const versionContentPairs = await resolveStackedVersionContent(
    groupsWithChangeGroupId.map((g: ActivityDiffGroup) => ({
      changeGroupId: g.last.changeGroupId!,
      pageId: g.last.pageId!,
      firstContentRef: activityContentRefs.get(g.first.id) ?? null,
    }))
  );

  // Build diff requests
  const diffRequests: DiffRequest[] = [];

  for (const group of diffGroups) {
    const firstActivity = activitiesForDiff.find(a => a.id === group.first.id);
    if (!firstActivity || !firstActivity.pageId) continue;

    let beforeContent: string | null = null;
    let afterContent: string | null = null;

    if (group.last.changeGroupId && group.last.pageId) {
      const compositeKey = `${group.last.pageId}:${group.last.changeGroupId}`;
      const versionPair = versionContentPairs.get(compositeKey);
      if (versionPair) {
        if (versionPair.beforeContentRef) {
          try {
            beforeContent = await readPageContent(versionPair.beforeContentRef);
          } catch {
            beforeContent = null;
          }
        }
        if (versionPair.afterContentRef) {
          try {
            afterContent = await readPageContent(versionPair.afterContentRef);
          } catch {
            afterContent = null;
          }
        }
      }
    }

    // Fallback to inline snapshot
    if (beforeContent === null && firstActivity.content) {
      beforeContent = firstActivity.content;
    }

    // Skip if we can't generate meaningful diff
    if (afterContent === null && beforeContent === null) continue;
    if (afterContent === null) continue;

    diffRequests.push({
      pageId: firstActivity.pageId,
      beforeContent,
      afterContent,
      group,
      driveId: firstActivity.driveId,
    });
  }

  // Generate diffs within budget
  const diffBudget = calculateDiffBudget(30000);
  const contentDiffs = generateDiffsWithinBudget(diffRequests, diffBudget);

  // ========================================
  // 4. AGGREGATED ACTIVITY SUMMARY
  // ========================================
  const activityByPersonPage: Record<string, {
    person: string;
    pageId: string;
    pageTitle: string;
    driveName: string;
    editCount: number;
    lastEdit: Date;
    operations: Set<string>;
    isOwnActivity: boolean;
  }> = {};

  // Also fetch own activity for summary
  const ownRawActivity = driveIds.length > 0 ? await db
    .select({
      actorId: activityLogs.userId,
      actorName: activityLogs.actorDisplayName,
      actorEmail: activityLogs.actorEmail,
      operation: activityLogs.operation,
      resourceType: activityLogs.resourceType,
      resourceId: activityLogs.resourceId,
      resourceTitle: activityLogs.resourceTitle,
      driveId: activityLogs.driveId,
      timestamp: activityLogs.timestamp,
      actorAccountType: users.accountType,
    })
    .from(activityLogs)
    .leftJoin(users, eq(users.id, activityLogs.userId))
    .where(
      and(
        inArray(activityLogs.driveId, driveIds),
        eq(activityLogs.userId, userId),
        gte(activityLogs.timestamp, fortyEightHoursAgo)
      )
    )
    .orderBy(desc(activityLogs.timestamp))
    .limit(50) : [];

  // Combine for summary
  const allActivity = [...rawActivity, ...ownRawActivity];

  allActivity.forEach(a => {
    if (a.resourceType !== 'page' || !a.resourceId) return;
    // For page resources, resourceId is the pageId — enforce view permission.
    if (!accessiblePages.has(a.resourceId)) return;
    // Key on the denormalized actorEmail (NOT NULL, snapshotted per row).
    // userId is nullable (FK ON DELETE SET NULL / system actors); keying on
    // it collapses every null-user row on a page into one bucket and
    // mislabels them as whichever actor was seen first.
    const key = `${a.actorEmail}-${a.resourceId}`;
    const driveName = driveDetails.find(d => d.id === a.driveId)?.name || 'Unknown';

    if (!activityByPersonPage[key]) {
      activityByPersonPage[key] = {
        person: modelContextName(a.actorName ?? a.actorEmail, a.actorAccountType),
        pageId: a.resourceId,
        pageTitle: a.resourceTitle || 'Untitled',
        driveName,
        editCount: 0,
        lastEdit: a.timestamp,
        operations: new Set(),
        isOwnActivity: a.actorId === userId,
      };
    }
    activityByPersonPage[key].editCount++;
    activityByPersonPage[key].operations.add(a.operation);
    if (a.timestamp > activityByPersonPage[key].lastEdit) {
      activityByPersonPage[key].lastEdit = a.timestamp;
    }
  });

  const aggregatedActivity = Object.values(activityByPersonPage)
    .sort((a, b) => b.editCount - a.editCount)
    .slice(0, 15);

  const othersActivity = aggregatedActivity.filter(a => !a.isOwnActivity);
  const ownActivity = aggregatedActivity.filter(a => a.isOwnActivity);

  // ========================================
  // 5. DIRECT MESSAGES
  // ========================================
  const userConversations = await db
    .select({ id: dmConversations.id })
    .from(dmConversations)
    .where(
      or(
        eq(dmConversations.participant1Id, userId),
        eq(dmConversations.participant2Id, userId)
      )
    );

  let unreadDMs: { from: string; content: string; sentAt: Date }[] = [];

  if (userConversations.length > 0) {
    const conversationIds = userConversations.map(c => c.id);
    const unreadMessagesList = await db
      .select({
        senderName: users.name,
        senderEmail: users.email,
        senderAccountType: users.accountType,
        content: directMessages.content,
        createdAt: directMessages.createdAt,
      })
      .from(directMessages)
      .leftJoin(users, eq(users.id, directMessages.senderId))
      .where(
        and(
          inArray(directMessages.conversationId, conversationIds),
          ne(directMessages.senderId, userId),
          eq(directMessages.isRead, false),
          eq(directMessages.isActive, true),
          // Exclude thread replies — pulse cron summary should reflect the
          // conversation stream, not panel-only thread replies.
          isNull(directMessages.parentId)
        )
      )
      .orderBy(desc(directMessages.createdAt))
      .limit(10);

    // Decrypt PII at the edge so DM sender names in the prompt are plaintext
    // — batched once per unique stored value. Emails only enter the batch
    // for rows with no sender name, mirroring the old `||` short-circuit
    // (no stored value decrypts to '', so raw-falsy ⇔ decrypted-falsy).
    const lookupDmPii = await decryptFieldValuesOnce(
      unreadMessagesList.flatMap((m) => [m.senderName, m.senderName ? null : m.senderEmail])
    );
    unreadDMs = unreadMessagesList.map((m) => ({
      from: modelContextName(lookupDmPii(m.senderName) || lookupDmPii(m.senderEmail)?.split('@')[0] || 'Someone', m.senderAccountType),
      content: m.content || '',
      sentAt: m.createdAt,
    }));
  }

  // ========================================
  // 6. PAGE CHAT MESSAGES
  // ========================================
  // Unified `messages` table since the message-table merge (epic
  // "Agent-Session Single Source of Truth", Phase 4 / D6). The page is reached
  // through `conversations.contextId` (the end-state authority, indexed)
  // rather than the transitional `messages.pageId`.
  const recentPageChatsRaw = driveIds.length > 0 ? await db
    .select({
      // Non-null by construction: `type = 'page'` conversations always carry
      // a contextId (`conversations_page_context_present_chk`, migration 0250).
      pageId: sql<string>`${conversations.contextId}`,
      pageTitle: pages.title,
      senderName: users.name,
      senderEmail: users.email,
      senderAccountType: users.accountType,
      content: messages.content,
      role: messages.role,
      createdAt: messages.createdAt,
    })
    .from(messages)
    .innerJoin(conversations, eq(conversations.id, messages.conversationId))
    .leftJoin(pages, eq(pages.id, conversations.contextId))
    .leftJoin(users, eq(users.id, messages.userId))
    .where(
      and(
        await accessibleConversations(actor, and(
          eq(conversations.type, 'page'),
          inArray(conversations.contextId, accessiblePagesList),
        )!),
        inArray(pages.driveId, driveIds),
        eq(messages.role, 'user'),
        eq(messages.isActive, true),
        gte(messages.createdAt, twentyFourHoursAgo),
        ne(messages.userId, userId)
      )
    )
    .orderBy(desc(messages.createdAt), desc(messages.id))
    .limit(15) : [];
  // Decrypt PII at the edge so page-chat sender names in the prompt are
  // plaintext — batched once per unique stored value, not once per row.
  const lookupChatPii = await decryptFieldValuesOnce(
    recentPageChatsRaw.flatMap((c) => [c.senderName, c.senderEmail])
  );
  const recentPageChats = recentPageChatsRaw.map((c) => ({
    ...c,
    senderName: lookupChatPii(c.senderName),
    senderEmail: lookupChatPii(c.senderEmail),
  }));

  const chatsByPage = recentPageChats
    .filter(chat => chat.pageId && accessiblePages.has(chat.pageId))
    .reduce((acc, chat) => {
    const key = chat.pageId;
    if (!acc[key]) {
      acc[key] = {
        pageTitle: chat.pageTitle || 'Untitled',
        messages: [],
      };
    }
    acc[key].messages.push({
      from: modelContextName(chat.senderName || chat.senderEmail?.split('@')[0] || 'Someone', chat.senderAccountType),
      content: chat.content?.substring(0, 500) || '',
      sentAt: chat.createdAt,
    });
    return acc;
  }, {} as Record<string, { pageTitle: string; messages: { from: string; content: string; sentAt: Date }[] }>);

  // ========================================
  // 7. MENTIONS & SHARES
  // ========================================
  const recentMentionsRaw = await db
    .select({
      mentionedByName: users.name,
      mentionedByAccountType: users.accountType,
      pageTitle: pages.title,
      createdAt: userMentions.createdAt,
    })
    .from(userMentions)
    .leftJoin(users, eq(users.id, userMentions.mentionedByUserId))
    .leftJoin(pages, eq(pages.id, userMentions.sourcePageId))
    .where(
      and(
        eq(userMentions.targetUserId, userId),
        gte(userMentions.createdAt, fortyEightHoursAgo),
        inArray(userMentions.sourcePageId, accessiblePagesList)
      )
    )
    .orderBy(desc(userMentions.createdAt))
    .limit(5);
  // Decrypt PII at the edge so mention author names in the prompt are
  // plaintext — batched once per unique stored value, not once per row.
  const lookupMentionPii = await decryptFieldValuesOnce(
    recentMentionsRaw.map((m) => m.mentionedByName)
  );
  const recentMentions = recentMentionsRaw.map((m) => ({
    ...m,
    mentionedByName: lookupMentionPii(m.mentionedByName),
  }));

  const recentSharesRaw = await db
    .select({
      pageTitle: pages.title,
      pageContent: pages.content,
      sharedByName: users.name,
      sharedByAccountType: users.accountType,
      grantedAt: pagePermissions.grantedAt,
    })
    .from(pagePermissions)
    .leftJoin(pages, eq(pages.id, pagePermissions.pageId))
    .leftJoin(users, eq(users.id, pagePermissions.grantedBy))
    .where(
      and(
        eq(pagePermissions.userId, userId),
        gte(pagePermissions.grantedAt, fortyEightHoursAgo),
        inArray(pagePermissions.pageId, accessiblePagesList)
      )
    )
    .orderBy(desc(pagePermissions.grantedAt))
    .limit(5);
  // Decrypt PII at the edge so share author names in the prompt are
  // plaintext — batched once per unique stored value, not once per row.
  const lookupSharePii = await decryptFieldValuesOnce(
    recentSharesRaw.map((s) => s.sharedByName)
  );
  const recentShares = recentSharesRaw.map((s) => ({
    ...s,
    sharedByName: lookupSharePii(s.sharedByName),
  }));

  // ========================================
  // 8. PREVIOUS PULSES (for deduplication)
  // ========================================
  const recentPulses = await readReusablePulseSummaries(actor, { provider: BACKGROUND_LIGHT_PROVIDER, modelId: BACKGROUND_LIGHT_MODEL });

  // ========================================
  // 9. TASKS
  // ========================================
  const endOfToday = new Date(startOfToday.getTime() + 24 * 60 * 60 * 1000);

  const overdueTasks = await db
    .select({
      title: pages.title,
      priority: taskItems.priority,
      dueDate: taskItems.dueDate,
    })
    .from(taskItems)
    .innerJoin(pages, eq(pages.id, taskItems.pageId))
    .where(
      and(
        or(eq(taskItems.assigneeId, userId), eq(taskItems.userId, userId)),
        ne(taskItems.status, 'completed'),
        lt(taskItems.dueDate, startOfToday),
        inArray(taskItems.pageId, accessiblePagesList)
      )
    )
    .orderBy(desc(taskItems.priority), taskItems.dueDate)
    .limit(10);

  const todayTasks = await db
    .select({
      title: pages.title,
      priority: taskItems.priority,
    })
    .from(taskItems)
    .innerJoin(pages, eq(pages.id, taskItems.pageId))
    .where(
      and(
        or(eq(taskItems.assigneeId, userId), eq(taskItems.userId, userId)),
        ne(taskItems.status, 'completed'),
        gte(taskItems.dueDate, startOfToday),
        lt(taskItems.dueDate, endOfToday),
        inArray(taskItems.pageId, accessiblePagesList)
      )
    )
    .orderBy(desc(taskItems.priority))
    .limit(10);

  const recentlyCompletedTasks = await db
    .select({ title: pages.title, completedAt: taskItems.completedAt })
    .from(taskItems)
    .innerJoin(pages, eq(pages.id, taskItems.pageId))
    .where(
      and(
        or(eq(taskItems.assigneeId, userId), eq(taskItems.userId, userId)),
        eq(taskItems.status, 'completed'),
        gte(taskItems.completedAt, twentyFourHoursAgo),
        inArray(taskItems.pageId, accessiblePagesList)
      )
    )
    .orderBy(desc(taskItems.completedAt))
    .limit(5);

  // ========================================
  // 10. CALENDAR EVENTS
  // ========================================
  const endOfTomorrow = new Date(endOfToday.getTime() + 24 * 60 * 60 * 1000);

  const calendarContext = await fetchCalendarContext({
    actor, model: { provider: BACKGROUND_LIGHT_PROVIDER, modelId: BACKGROUND_LIGHT_MODEL },
    driveIds, now, endOfToday, endOfTomorrow,
  });
  const { happeningNow, upcomingToday } = calendarContext;
  const tomorrowEvents = calendarContext.tomorrow;
  const pendingRsvps = calendarContext.pendingInvites;
  const allCalendarEvents = calendarContext.allEvents;
  // SEC-2/3 (D-OW-62): every org whose drive, page or calendar event can feed this summary; readers must satisfy all.
  const contributingOrgIds = [...new Set([
      ...await pulseSourceOrgIds({ driveIds, pageIds: accessiblePagesList, calendar: calendarContext }),
      ...recentPulses.flatMap((pulse) => pulse.orgIds),
    ])].sort();

  // ========================================
  // BUILD THE RICH CONTEXT WITH DIFFS
  // ========================================
  const contextData = {
    userName,
    workspace: {
      drives: driveDetails.map(d => ({
        name: d.name,
        description: d.description || undefined,
        teamMembers: teamByDrive[d.id] || [],
      })),
    },

    // THE KEY: Actual content diffs showing WHAT changed
    contentChanges: contentDiffs.map((diff: StackedDiff & { driveId: string }) => ({
      page: diff.pageTitle || 'Untitled',
      actors: diff.actors,
      primaryActor: diff.primaryActor,
      editCount: diff.collapsedCount,
      timeRange: diff.timeRange,
      isAiGenerated: diff.isAiGenerated,
      // The actual diff showing what was written/changed
      diff: diff.unifiedDiff,
      stats: diff.stats,
    })),

    // Activity summary (for context on who's been active)
    activitySummary: othersActivity.map(a => ({
      person: a.person,
      page: a.pageTitle,
      drive: a.driveName,
      editCount: a.editCount,
      actions: Array.from(a.operations),
      lastActive: a.lastEdit.toISOString(),
    })),

    // Direct messages - full content
    directMessages: unreadDMs.map(m => ({
      from: m.from,
      message: m.content,
      sentAt: m.sentAt.toISOString(),
    })),

    // Page discussions
    pageDiscussions: Object.entries(chatsByPage).map(([_, data]) => ({
      page: data.pageTitle,
      messages: data.messages.map(m => ({
        from: m.from,
        message: m.content,
        sentAt: m.sentAt.toISOString(),
      })),
    })),

    mentions: recentMentions.map(m => ({
      by: modelContextName(m.mentionedByName || 'Someone', m.mentionedByAccountType),
      inPage: m.pageTitle || 'a page',
      when: m.createdAt.toISOString(),
    })),

    sharedWithYou: recentShares.map(s => ({
      page: s.pageTitle || 'a page',
      by: modelContextName(s.sharedByName || 'Someone', s.sharedByAccountType),
      preview: s.pageContent?.substring(0, 500) || '',
      when: s.grantedAt?.toISOString(),
    })),

    tasks: {
      overdue: overdueTasks.map(t => ({
        title: t.title,
        priority: t.priority,
        dueDate: t.dueDate?.toISOString(),
      })),
      dueToday: todayTasks.map(t => ({
        title: t.title,
        priority: t.priority,
      })),
      recentlyCompleted: recentlyCompletedTasks.map(t => ({
        title: t.title,
        completedAt: t.completedAt?.toISOString(),
      })),
    },

    calendar: {
      happeningNow: happeningNow.map(e => ({
        title: e.title,
        location: e.location || undefined,
        endAt: e.allDay ? 'All day' : formatDateInTimezone(e.endAt, userTimezone),
        allDay: e.allDay,
      })),
      upcomingToday: upcomingToday.map(e => ({
        title: e.title,
        location: e.location || undefined,
        startAt: e.allDay ? 'All day' : formatDateInTimezone(e.startAt, userTimezone),
        endAt: e.allDay ? 'All day' : formatDateInTimezone(e.endAt, userTimezone),
        allDay: e.allDay,
      })),
      tomorrow: tomorrowEvents.map(e => ({
        title: e.title,
        location: e.location || undefined,
        startAt: e.allDay ? 'All day' : formatDateInTimezone(e.startAt, userTimezone),
        allDay: e.allDay,
      })),
      pendingInvites: pendingRsvps.map(r => ({
        title: r.eventTitle,
        startAt: r.allDay ? 'All day' : formatDateInTimezone(r.startAt, userTimezone),
      })),
    },

    ownRecentActivity: ownActivity.slice(0, 5).map(a => ({
      page: a.pageTitle,
      editCount: a.editCount,
      lastActive: a.lastEdit.toISOString(),
    })),

    // Previous pulses for deduplication - DO NOT repeat this information
    previousPulses: recentPulses.map(p => ({
      message: p.summary,
      sentAt: p.generatedAt.toISOString(),
    })),
  };

  // Determine time of day in user's timezone
  const { timeOfDay } = getUserTimeOfDay(userTimezone);

  // Build prompt
  const userPrompt = `You're checking in with ${userName}. It's ${timeOfDay}.

Here's the workspace context you're aware of:
${JSON.stringify(contextData, null, 2)}

Remember: Check "previousPulses" - don't repeat anything you've already said. Find something fresh or say something different.

What would be genuinely useful or interesting to say right now? Maybe it's an observation, a nudge, encouragement, or just acknowledging things are quiet. Don't just report changes - be a thoughtful presence.`;

  // Get AI provider
  const providerResult = await createAIProvider(userId, {
    selectedProvider: BACKGROUND_LIGHT_PROVIDER,
    selectedModel: BACKGROUND_LIGHT_MODEL,
  }, { driveId: null, contentDriveIds: [...driveIds, ...calendarContext.sourceDriveIds], contentOrgIds: contributingOrgIds });

  if (isProviderError(providerResult)) {
    // Throws before any model call — the caller's finally releases the reservation.
    throw new Error(providerResult.error);
  }

  // Generate summary. A throw here propagates to the caller, whose finally releases
  // the still-unsettled hold.
  const result = await generateText({
    model: providerResult.model,
    system: `${PULSE_SYSTEM_PROMPT}\n\n${buildTimestampSystemPrompt(userTimezone)}`,
    messages: [{ role: 'user', content: userPrompt }],
    temperature: 0.7,
    maxRetries: 3,
  });

  const summary = result.text.trim();

  // Track AI usage. Passing holdId hands the reservation to trackUsage, which settles
  // it atomically with the debit (or releases it if there was nothing billable).
  const usage = result.usage;
  discardUsageOutcome(AIMonitoring.trackUsage({
    // BYOK (ADR 0009): the factory decided whose key ran, judged on every drive and org whose content this
    // pulse carries (not known yet at the gate). On the person's own key the row is recorded, never charged,
    // and the gate's hold is released.
    keySource: providerResult.keySource,
    userId,
    provider: providerResult.provider,
    model: providerResult.modelName,
    source: 'pulse',
    inputTokens: usage?.inputTokens,
    outputTokens: usage?.outputTokens,
    totalTokens: usage ? ((usage.inputTokens ?? 0) + (usage.outputTokens ?? 0)) : undefined,
    cachedInputTokens: usage?.cachedInputTokens,
    reasoningTokens: usage?.reasoningTokens,
    providerCostDollars: extractOpenRouterCostDollars(result.steps),
    openrouterGenerationIds: extractOpenRouterGenerationIds(result.steps),
    holdId,
    walletId,
    success: true,
  }));
  // The hold is now owned by trackUsage — keep the caller's finally from releasing it.
  markHandedOff();

  // Extract greeting
  let greeting: string | null = null;
  const greetingMatch = summary.match(/^([^.!?]+[!])\s*/);
  if (greetingMatch) {
    greeting = greetingMatch[1];
  }

  // Save to database
  const sixHoursAgoForPeriod = new Date(now.getTime() - 6 * 60 * 60 * 1000);
  const expiresAt = new Date(now.getTime() + 6 * 60 * 60 * 1000);

  await db.insert(pulseSummaries).values({
    userId,
    summary,
    greeting,
    type: 'scheduled',
    orgIds: contributingOrgIds,
    contextData: {
      ...REUSABLE_SUMMARY,
      workspace: contextData.workspace,
      workingOn: contextData.activitySummary.slice(0, 5).map(a => ({
        person: a.person,
        page: a.page,
        driveName: a.drive,
        action: a.actions[0] || 'update',
      })),
      tasks: {
        dueToday: contextData.tasks.dueToday.length,
        dueThisWeek: 0,
        overdue: contextData.tasks.overdue.length,
        completedThisWeek: contextData.tasks.recentlyCompleted.length,
        recentlyCompleted: contextData.tasks.recentlyCompleted.map(t => t.title).filter((t): t is string => !!t),
        upcoming: contextData.tasks.dueToday.map(t => t.title).filter((t): t is string => !!t),
        overdueItems: contextData.tasks.overdue.map(t => ({ title: t.title || '', priority: t.priority })),
      },
      messages: {
        unreadCount: unreadDMs.length,
        recentSenders: [...new Set(unreadDMs.map(m => m.from))],
        recentMessages: unreadDMs.slice(0, 5).map(m => ({ from: m.from, preview: m.content.substring(0, 300) })),
      },
      mentions: contextData.mentions.map(m => ({ by: m.by, inPage: m.inPage })),
      notifications: [],
      sharedWithYou: contextData.sharedWithYou.map(s => ({ page: s.page, by: s.by })),
      contentChanges: contextData.contentChanges.slice(0, 5).map((c: { page: string; primaryActor: string }) => ({
        page: c.page,
        by: c.primaryActor || 'Someone',
      })),
      pages: {
        updatedToday: contextData.activitySummary.filter(a => new Date(a.lastActive) >= startOfToday).length,
        updatedThisWeek: contextData.activitySummary.length,
        recentlyUpdated: contextData.activitySummary.slice(0, 5).map(a => ({ title: a.page, updatedBy: a.person })),
      },
      activity: {
        collaboratorNames: [...new Set(contextData.activitySummary.map(a => a.person))],
        recentOperations: contextData.activitySummary.slice(0, 5).map(a => `${a.person} edited "${a.page}"`),
      },
      calendar: {
        happeningNow: happeningNow.length,
        upcomingToday: upcomingToday.length,
        tomorrow: tomorrowEvents.length,
        pendingInvites: pendingRsvps.length,
        events: allCalendarEvents.slice(0, 5).map(e => ({
          title: e.title,
          startAt: e.startAt.toISOString(),
        })),
      },
    },
    aiProvider: providerResult.provider,
    aiModel: providerResult.modelName,
    periodStart: sixHoursAgoForPeriod,
    periodEnd: now,
    generatedAt: now,
    expiresAt,
  });

  loggers.api.info('Pulse cron: Generated summary for user', {
    userId,
    summaryLength: summary.length,
    diffCount: contentDiffs.length,
    contextSize: JSON.stringify(contextData).length,
  });
}

// Also support GET for easy cron setup (some cron services only support GET)
export async function GET(req: Request) {
  return POST(req);
}
