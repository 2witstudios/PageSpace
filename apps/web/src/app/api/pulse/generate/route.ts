import { NextResponse } from 'next/server';
import { generateText } from 'ai';
import { authenticateRequestWithOptions, isAuthError } from '@/lib/auth';
import { createAIProvider, isProviderError } from '@/lib/ai/core/provider-factory';
import { buildTimestampSystemPrompt, getUserTimeOfDay, getStartOfTodayInTimezone, isValidTimezone, normalizeTimezone, formatDateInTimezone } from '@/lib/ai/core/timestamp-utils';
import { BACKGROUND_LIGHT_PROVIDER, BACKGROUND_LIGHT_MODEL, resolveProviderModel } from '@/lib/ai/core/ai-providers-config';
import { resolveModelKeySource } from '@/lib/ai/core/model-key-source';
import { db } from '@pagespace/db/db'
import { eq, and, or, lt, gte, ne, desc, inArray, isNotNull, isNull, sql } from '@pagespace/db/operators'
import { users } from '@pagespace/db/schema/auth'
import { decryptField, decryptFieldValuesOnce } from '@pagespace/lib/encryption/field-crypto'
import { pages, drives, userMentions } from '@pagespace/db/schema/core'
import { conversations, messages } from '@pagespace/db/schema/conversations'
import { activityLogs } from '@pagespace/db/schema/monitoring'
import { driveMembers, pagePermissions } from '@pagespace/db/schema/members'
import { taskItems } from '@pagespace/db/schema/tasks'
import { directMessages, dmConversations } from '@pagespace/db/schema/social'
import { pulseSummaries } from '@pagespace/db/schema/dashboard';
import { userAutomationPreferences } from '@pagespace/db/schema/automation-preferences';
import { resolvePulseEnabled } from '@pagespace/lib/billing/automation-preferences';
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
import { syncBrowserTimezone } from '@pagespace/lib/services/user-timezone';
import { AIMonitoring, discardUsageOutcome, extractOpenRouterCostDollars, extractOpenRouterGenerationIds } from '@pagespace/lib/monitoring/ai-monitoring';
import { canConsumeAI } from '@pagespace/lib/billing/credit-gate';
import { PERSONAL_SPEND } from '@pagespace/lib/billing/spend-target';
import { MAX_CHAT_INFLIGHT } from '@pagespace/lib/billing/credit-pricing';
import { releaseHold } from '@pagespace/lib/billing/credit-consume';
import { creditGateErrorResponse } from '@/lib/subscription/credit-gate-response';
import { toPersonalSubscriptionTier } from '@pagespace/lib/billing/subscription-tiers';

import { PULSE_SYSTEM_PROMPT } from '../pulse-prompt';
import { actorFromAuth } from '@/lib/auth/request-actor';
import { accessibleConversations } from '@pagespace/lib/permissions/accessible-conversations';
import { modelContextName } from '@/lib/ai/core/model-context-name';

const AUTH_OPTIONS = { allow: ['session'] as const };

export async function POST(req: Request) {
  const auth = await authenticateRequestWithOptions(req, AUTH_OPTIONS);
  if (isAuthError(auth)) return auth.error;
  const userId = auth.userId;

  // Credit-gate reservation, released when usage is billed below. Hoisted so the
  // finally can free it on any pre-generation early return/throw after the gate.
  let holdId: string | undefined;
  // The wallet the hold was placed on, settled against with it (WAL-5).
  let walletId: string | undefined;
  let holdHandedOff = false;
  try {
    // Parse request body for timezone
    let clientTimezone: string | undefined;
    try {
      const body = await req.json();
      const requestedTimezone = typeof body?.timezone === 'string' ? body.timezone.trim() : undefined;
      if (requestedTimezone && isValidTimezone(requestedTimezone)) {
        clientTimezone = requestedTimezone;
      }
    } catch {
      // No body or invalid JSON is fine - timezone is optional
    }

    // Get user info for personalization
    const [user] = await db.select().from(users).where(eq(users.id, userId));
    if (!user) {
      return NextResponse.json({ error: 'User not found' }, { status: 404 });
    }
    // Decrypt PII at the edge so the pulse prompt addresses the user in plaintext.
    const userNamePlain = await decryptField(user.name);
    const userEmailPlain = await decryptField(user.email);
    const userName = userNamePlain || userEmailPlain?.split('@')[0] || 'there';

    // Honor the user's Pulse on/off toggle (opt-out: no row ⇒ enabled). This is the
    // authoritative enforcement point: the cron filters disabled users and GET /api/pulse
    // suppresses shouldRefresh, but a disabled user must NEVER be able to spend credits on
    // Pulse via a direct/stale POST here. No-op (no model call, no charge) when off.
    const [pulsePref] = await db
      .select({ pulseEnabled: userAutomationPreferences.pulseEnabled })
      .from(userAutomationPreferences)
      .where(eq(userAutomationPreferences.userId, userId));
    if (!resolvePulseEnabled(pulsePref)) {
      return NextResponse.json({ skipped: true, reason: 'pulse_disabled' });
    }

    // Prepaid credit gate: block out-of-credits users before any context gathering or model invocation.
    // Safe in billing-disabled deployments (returns unlimited) and lazy-inits balances.
    // This is the on-demand (user-triggered) Pulse path; the cron path is intentionally
    // NOT gated so a failed bill can't 500 the batch.
    // The model isn't resolved yet, so the hold uses the default flat estimate and the chat concurrency cap.
    const gatePulse = async (): Promise<Response | null> => {
      const creditGate = await canConsumeAI(userId, toPersonalSubscriptionTier(user.subscriptionTier), {
        // Pulse summarizes the person's own workspace and is not a drive session, so it
        // spends their personal credits (SPEND-8).
        spend: PERSONAL_SPEND,
        maxInFlight: MAX_CHAT_INFLIGHT,
      });
      if (!creditGate.allowed) {
        loggers.api.warn('Pulse generate: AI credit gate denied', { userId, reason: creditGate.reason });
        return creditGateErrorResponse(creditGate.reason, creditGate.refusal);
      }
      // The gate's reservation for this call, released when usage is billed below.
      holdId = creditGate.holdId;
      walletId = creditGate.walletId;
      return null;
    };
    // BYOK (ADR 0009): whose key runs is only known once the drives and orgs the pulse reads are (the factory decides
    // it below), and on the person's own key a pulse needs no PageSpace credits. So someone who may run on their own
    // key is gated after that decision, and only if it is PageSpace's key; everyone else is gated here, as before.
    const mayRunOnOwnKey = (await resolveModelKeySource({ userId, provider: resolveProviderModel(BACKGROUND_LIGHT_PROVIDER, BACKGROUND_LIGHT_MODEL).provider, driveId: null })).source !== 'managed';
    if (!mayRunOnOwnKey) {
      const refused = await gatePulse();
      if (refused) return refused;
    }

    // Determine timezone: use client-provided, then stored preference, then UTC
    const userTimezone = clientTimezone || normalizeTimezone(user?.timezone);

    // Keep the stored timezone in step with the browser — but never over one the person picked
    // by hand in Settings (SLP-2.4: the same rule app load follows).
    if (clientTimezone && clientTimezone !== user?.timezone) {
      await syncBrowserTimezone(userId, clientTimezone);
    }

    // Time windows - use user's timezone for "today" calculations
    const now = new Date();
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
      getMemberDriveIds(actorFromAuth(auth), { includeTrashed: true }),
      accessiblePageIds(actorFromAuth(auth)),
    ]);
    // POL-8: the digest's model reads only drives (and pages in drives) whose org allows it.
    const { driveIds, pageIds: accessiblePagesList } = await scopeReadableByModel(
      { provider: BACKGROUND_LIGHT_PROVIDER, modelId: BACKGROUND_LIGHT_MODEL },
      { driveIds: userDrives, pageIds: allAccessiblePages },
    );
    const accessiblePages = new Set(accessiblePagesList);

    // ========================================
    // 1. WORKSPACE CONTEXT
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

    // Get team members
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
    // Get activity logs WITH contentRef for diff generation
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
          ne(activityLogs.userId, userId), // Only others' activity
          gte(activityLogs.timestamp, fortyEightHoursAgo)
        )
      )
      .orderBy(desc(activityLogs.timestamp))
      .limit(100) : [];

    // ========================================
    // 3. GENERATE ACTUAL CONTENT DIFFS
    // ========================================
    // Filter to page content changes that we can diff
    const pageActivities = rawActivity.filter(
      a => a.pageId &&
           accessiblePages.has(a.pageId) &&
           a.driveId &&
           a.resourceType === 'page' &&
           (a.operation === 'update' || a.operation === 'create') &&
           (a.contentRef || a.contentSnapshot)
    );

    // Convert to ActivityForDiff format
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

    // Generate diffs within budget (generous budget for Pulse)
    const diffBudget = calculateDiffBudget(30000); // ~7.5k tokens for diffs
    const contentDiffs = generateDiffsWithinBudget(diffRequests, diffBudget);

    // ========================================
    // 4. AGGREGATE ACTIVITY SUMMARY
    // ========================================
    // Group by person+page for summary
    const activityByPersonPage: Record<string, {
      person: string;
      pageId: string;
      pageTitle: string;
      driveName: string;
      editCount: number;
      lastEdit: Date;
    }> = {};

    rawActivity.forEach(a => {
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
        };
      }
      activityByPersonPage[key].editCount++;
      if (a.timestamp > activityByPersonPage[key].lastEdit) {
        activityByPersonPage[key].lastEdit = a.timestamp;
      }
    });

    const aggregatedActivity = Object.values(activityByPersonPage)
      .sort((a, b) => b.editCount - a.editCount)
      .slice(0, 10);

    // ========================================
    // 5. DIRECT MESSAGES - Full content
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
            // Exclude thread replies — pulse summaries should reflect the
            // conversation stream, not panel-only thread replies. PR 5 will
            // surface thread activity through a dedicated thread digest.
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
    // 6. PAGE CHAT DISCUSSIONS
    // ========================================
    // Unified `messages` table since the message-table merge (epic
    // "Agent-Session Single Source of Truth", Phase 4 / D6). The page is
    // reached through `conversations.contextId` (the end-state authority,
    // indexed) rather than the transitional `messages.pageId`.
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
        createdAt: messages.createdAt,
      })
      .from(messages)
      .innerJoin(conversations, eq(conversations.id, messages.conversationId))
      .leftJoin(pages, eq(pages.id, conversations.contextId))
      .leftJoin(users, eq(users.id, messages.userId))
      .where(
        and(
          await accessibleConversations(actorFromAuth(auth), and(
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
    const recentPulses = await readReusablePulseSummaries(actorFromAuth(auth), { provider: BACKGROUND_LIGHT_PROVIDER, modelId: BACKGROUND_LIGHT_MODEL });

    // ========================================
    // 9. TASKS
    // ========================================
    const endOfToday = new Date(startOfToday.getTime() + 24 * 60 * 60 * 1000);

    const overdueTasks = await db
      .select({ title: pages.title, priority: taskItems.priority })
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
      .orderBy(desc(taskItems.priority))
      .limit(5);

    const todayTasks = await db
      .select({ title: pages.title, priority: taskItems.priority })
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
      .limit(5);

    // ========================================
    // 10. CALENDAR EVENTS
    // ========================================
    const endOfTomorrow = new Date(endOfToday.getTime() + 24 * 60 * 60 * 1000);

    const calendarContext = await fetchCalendarContext({
      actor: actorFromAuth(auth), model: { provider: BACKGROUND_LIGHT_PROVIDER, modelId: BACKGROUND_LIGHT_MODEL },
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
      activitySummary: aggregatedActivity.map(a => ({
        person: a.person,
        page: a.pageTitle,
        drive: a.driveName,
        editCount: a.editCount,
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
      })),

      sharedWithYou: recentShares.map(s => ({
        page: s.pageTitle || 'a page',
        by: modelContextName(s.sharedByName || 'Someone', s.sharedByAccountType),
      })),

      tasks: {
        overdue: overdueTasks.map(t => ({ title: t.title, priority: t.priority })),
        dueToday: todayTasks.map(t => ({ title: t.title, priority: t.priority })),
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

      // Previous pulses for deduplication - DO NOT repeat this information
      previousPulses: recentPulses.map(p => ({
        message: p.summary,
        sentAt: p.generatedAt.toISOString(),
      })),
    };

    // Determine greeting based on time of day in user's timezone
    const { timeOfDay } = getUserTimeOfDay(userTimezone);

    // Build prompt for AI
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
      loggers.api.error('Failed to create AI provider for pulse', { error: providerResult.error });
      return NextResponse.json({ error: providerResult.error }, { status: providerResult.status });
    }

    // BYOK: the deferred gate, for someone who may have run on their own key but whose pulse runs on PageSpace's.
    if (mayRunOnOwnKey && providerResult.keySource !== 'user_key') {
      const refused = await gatePulse();
      if (refused) return refused;
    }

    // Generate summary
    const result = await generateText({
      model: providerResult.model,
      system: `${PULSE_SYSTEM_PROMPT}\n\n${buildTimestampSystemPrompt(userTimezone)}`,
      messages: [{ role: 'user', content: userPrompt }],
      temperature: 0.7,
      maxRetries: 3,
    });

    const summary = result.text.trim();

    // Track AI usage
    const usage = result.usage;
    discardUsageOutcome(AIMonitoring.trackUsage({
      // BYOK (ADR 0009): the factory decided whose key ran, judged on every drive and org whose content this
      // pulse carries. On the person's own key the row is recorded and never charged (no hold was taken).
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
      success: true,
      holdId,
      walletId,
    }));
    // trackUsage owns the hold release from here.
    holdHandedOff = true;

    // Extract greeting
    let greeting: string | null = null;
    const greetingMatch = summary.match(/^([^.!?]+[!])\s*/);
    if (greetingMatch) {
      greeting = greetingMatch[1];
    }

    // Save to database
    const sixHoursAgo = new Date(now.getTime() - 6 * 60 * 60 * 1000);
    const expiresAt = new Date(now.getTime() + 6 * 60 * 60 * 1000);

    const [savedSummary] = await db.insert(pulseSummaries).values({
      userId,
      summary,
      greeting,
      type: 'on_demand',
      orgIds: contributingOrgIds,
      contextData: {
        ...REUSABLE_SUMMARY,
        workspace: contextData.workspace,
        workingOn: contextData.activitySummary.slice(0, 5).map(a => ({
          person: a.person,
          page: a.page,
          driveName: a.drive,
          action: 'update',
        })),
        tasks: {
          dueToday: contextData.tasks.dueToday.length,
          dueThisWeek: 0,
          overdue: contextData.tasks.overdue.length,
          completedThisWeek: 0,
          recentlyCompleted: [],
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
      periodStart: sixHoursAgo,
      periodEnd: now,
      generatedAt: now,
      expiresAt,
    }).returning();

    loggers.api.info('Generated pulse summary', {
      userId,
      summaryId: savedSummary.id,
      summaryLength: summary.length,
      diffCount: contentDiffs.length,
      contextSize: JSON.stringify(contextData).length,
    });

    return NextResponse.json({
      id: savedSummary.id,
      summary,
      greeting,
      generatedAt: savedSummary.generatedAt,
      expiresAt: savedSummary.expiresAt,
      contextData: savedSummary.contextData,
    });

  } catch (error) {
    loggers.api.error('Error generating pulse summary:', error as Error);
    return NextResponse.json({ error: 'Failed to generate pulse summary' }, { status: 500 });
  } finally {
    // Generation never reached trackUsage (pre-generation error/exit) — free the hold.
    if (holdId && !holdHandedOff) void releaseHold(holdId).catch(() => {});
  }
}
