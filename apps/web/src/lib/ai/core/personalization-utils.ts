/**
 * Personalization utilities for AI system prompt injection.
 *
 * The profile content lives as pages in the user's Home drive (see
 * `@pagespace/lib/memory/memory-pages`). This module reads those pages and
 * enforces the injection budget, since a page — unlike the old settings
 * textarea — has no server-side length cap of its own.
 */

import { eq } from '@pagespace/db/operators';
import { db } from '@pagespace/db/db';
import { users } from '@pagespace/db/schema/auth';
import { userPersonalization } from '@pagespace/db/schema/personalization';
import { readMemoryPages } from '@pagespace/lib/memory/memory-pages';
import {
  MAX_FIELD_LENGTH,
  MAX_TOTAL_INJECTION_LENGTH,
  type MemoryField,
} from '@/lib/memory/budgets';
import { loggers } from '@pagespace/lib/logging/logger-config';
import type { AccessActor } from '@pagespace/lib/permissions/access-actor';
import { checkDerivedContentAccess } from '@pagespace/lib/permissions/org-derived-content';
import { orgsReadableByModel } from './org-model-policy';
import type { PersonalizationInfo } from './system-prompt';

// Budgets live in one place; see budgets.ts for why all three consumers must agree.
const TRUNCATION_MARKER = '\n[truncated]';

const FIELD_ORDER: readonly MemoryField[] = ['rules', 'writingStyle', 'bio'];

/**
 * Truncate on a line boundary where possible.
 *
 * Cutting mid-line can leave a negated instruction reading as its opposite
 * ("Never use em dashes" → "Never use em"), so prefer dropping the partial
 * trailing line entirely.
 */
function truncateField(content: string, maxLength: number): string {
  if (content.length <= maxLength) return content;

  const budget = maxLength - TRUNCATION_MARKER.length;
  const clipped = content.slice(0, Math.max(0, budget));
  const lastBreak = clipped.lastIndexOf('\n');
  const body = lastBreak > budget * 0.5 ? clipped.slice(0, lastBreak) : clipped;

  return body.trimEnd() + TRUNCATION_MARKER;
}

/**
 * Fetch the actor's own personalization for prompt injection.
 *
 * Returns null when personalization is disabled, unconfigured, or empty — and
 * when memory discovery distilled it from an org whose sign-in policy refuses
 * the actor's credential (SEC-2/3, D-OW-62): the memory is one free-text merge,
 * so it is withheld whole rather than served with that org's content in it.
 * And withheld whole, for the same reason, from a turn on the person's own
 * OpenRouter key when it was distilled from any org's content (ADR 0009 I6): a
 * personal OpenRouter account never carries an org's content. Likewise when one
 * of those orgs does not allow the model the turn runs on (POL-8).
 * Errors are swallowed — personalization is optional and must never take a
 * conversation down with it.
 */
export async function getUserPersonalization(
  actor: AccessActor,
  options: {
    readonly modelKeySource?: 'managed' | 'user_key';
    /** The model the turn resolved. */
    readonly model?: { readonly provider: string; readonly modelId: string };
  } = {},
): Promise<PersonalizationInfo | null> {
  const { userId } = actor;
  try {
    const personalization = await db.query.userPersonalization.findFirst({
      where: eq(userPersonalization.userId, userId),
      columns: {
        enabled: true,
        bio: true,
        writingStyle: true,
        rules: true,
        bioPageId: true,
        writingStylePageId: true,
        rulesPageId: true,
        memoryOrgIds: true,
      },
    });

    if (!personalization || !personalization.enabled) {
      return null;
    }

    if (options.modelKeySource === 'user_key' && personalization.memoryOrgIds.length > 0) {
      loggers.api.debug('Personalization withheld: distilled from an org, on a turn on the person\'s own key', { userId });
      return null;
    }

    if (options.model && personalization.memoryOrgIds.length > 0) {
      const allowed = new Set(await orgsReadableByModel(options.model, personalization.memoryOrgIds));
      if (personalization.memoryOrgIds.some((orgId) => !allowed.has(orgId))) {
        loggers.api.debug('Personalization withheld: an org it was distilled from does not allow this model', { userId });
        return null;
      }
    }

    const access = await checkDerivedContentAccess(actor, personalization.memoryOrgIds);
    if (!access.allowed) {
      loggers.api.debug('Personalization withheld: an org it was distilled from refuses this sign-in', {
        userId,
        code: access.code,
      });
      return null;
    }

    const pageContent = await readMemoryPages(userId);

    /**
     * The legacy column is a fallback for users the backfill has not reached —
     * NOT a shadow copy that outlives the page.
     *
     * Keyed on whether a pointer EXISTS, not on whether content came back.
     * `readMemoryPages` omits a page that has been trashed or deleted, so
     * falling back on missing content would resurrect the pre-deletion text
     * and keep injecting it into every prompt after the user deleted the page
     * to stop exactly that. A present pointer therefore means "the page is the
     * source of truth", and an empty result from it means empty.
     */
    const legacyFor = (field: MemoryField, pointer: string | null): string => {
      if (pointer) return pageContent[field] ?? '';
      return pageContent[field] ?? personalization[field] ?? '';
    };

    const raw: Record<MemoryField, string> = {
      bio: legacyFor('bio', personalization.bioPageId),
      writingStyle: legacyFor('writingStyle', personalization.writingStylePageId),
      rules: legacyFor('rules', personalization.rulesPageId),
    };

    // Per-field budget.
    const trimmed: Record<MemoryField, string> = {
      bio: truncateField(raw.bio.trim(), MAX_FIELD_LENGTH.bio),
      writingStyle: truncateField(raw.writingStyle.trim(), MAX_FIELD_LENGTH.writingStyle),
      rules: truncateField(raw.rules.trim(), MAX_FIELD_LENGTH.rules),
    };

    const fieldTruncated =
      trimmed.bio.length < raw.bio.trim().length ||
      trimmed.writingStyle.length < raw.writingStyle.trim().length ||
      trimmed.rules.length < raw.rules.trim().length;

    // Total budget. Spend it in priority order — rules and writing style change
    // AI behaviour directly, bio is context — rather than scaling every field
    // down proportionally, which would corrupt all three at once.
    let remaining = MAX_TOTAL_INJECTION_LENGTH;
    const budgeted: Partial<Record<MemoryField, string>> = {};
    let overBudget = false;

    for (const field of FIELD_ORDER) {
      const value = trimmed[field];
      if (!value) continue;

      if (value.length <= remaining) {
        budgeted[field] = value;
        remaining -= value.length;
        continue;
      }

      overBudget = true;
      if (remaining > TRUNCATION_MARKER.length * 4) {
        budgeted[field] = truncateField(value, remaining);
      }
      remaining = 0;
    }

    // Warn when EITHER budget cut content. A field trimmed to its own limit
    // that then fits the total would otherwise truncate silently, which is the
    // case most likely to surprise a user who wrote a long page by hand.
    if (overBudget || fieldTruncated) {
      loggers.api.warn('Personalization truncated to fit the injection budget', {
        userId,
        fieldBudgetTruncated: fieldTruncated,
        totalBudgetTruncated: overBudget,
        totalLimit: MAX_TOTAL_INJECTION_LENGTH,
      });
    }

    if (!budgeted.bio && !budgeted.writingStyle && !budgeted.rules) {
      return null;
    }

    return {
      bio: budgeted.bio,
      writingStyle: budgeted.writingStyle,
      rules: budgeted.rules,
      enabled: true,
    };
  } catch (error) {
    loggers.api.error('Failed to fetch user personalization', { userId, error });
    return null;
  }
}

/**
 * Fetch user's IANA timezone from the database.
 * Returns undefined if not set or on error.
 */
export async function getUserTimezone(
  userId: string
): Promise<string | undefined> {
  try {
    const [user] = await db
      .select({ timezone: users.timezone })
      .from(users)
      .where(eq(users.id, userId));
    return user?.timezone ?? undefined;
  } catch {
    return undefined;
  }
}

/**
 * Resolve the timezone a request should be interpreted in: explicit value
 * wins, else the caller's profile timezone, else UTC.
 *
 * This three-tier order is the API-wide convention for every route that turns
 * a *naive* wall-clock datetime into an instant (tasks, task triggers,
 * calendar events) — a task due "tomorrow at 7pm" and an event "tomorrow at
 * 7pm" must land at the same instant for the same caller. Keep the resolution
 * here rather than re-deriving it per route: an omitted `timezone` silently
 * offsetting a stored instant is invisible at the call site, so each
 * independent copy is a coin flip (#2404).
 *
 * A blank or whitespace-only explicit value counts as absent. Routes must
 * therefore leave `timezone` OPTIONAL in their schema — a Zod
 * `.default('UTC')` makes "absent" indistinguishable from "explicitly UTC"
 * before this function ever sees it.
 *
 * The profile lookup only runs when there is no explicit value, so callers
 * that always send one pay no query.
 */
export async function resolveTimezone(
  explicit: string | null | undefined,
  userId: string
): Promise<string> {
  const trimmed = explicit?.trim();
  if (trimmed) return trimmed;
  return (await getUserTimezone(userId)) || 'UTC';
}
