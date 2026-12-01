/**
 * Dreams cron (SLP-3.2) — hourly.
 *
 * Dreams each dream-enabled agent once per local night for its owner:
 * `loadDreamCandidates` reads every dream-enabled agent and
 * `selectDreamCandidates` keeps those whose owner is at local hour 02–05,
 * idle 4h+, entitled to Memory, has talked with the agent since its last
 * dream, and whose agent has not dreamed in 20h. Each is dreamed in turn by
 * `runDream`, which reserves the owner's credits before its model call.
 *
 * One run stops starting dreams after RUN_BUDGET_MS so it never overlaps the
 * next tick by much; whoever is left is picked up next hour, still inside
 * their night (the window gives four ticks). One owner's failure never stops
 * the others.
 *
 * Security: HMAC-signed cron requests via cron-curl (X-Cron-Timestamp/Nonce/Signature)
 * Trigger via: cron-curl POST http://web:3000/api/cron/dreams
 */

import { NextResponse } from 'next/server';
import { validateSignedCronRequest } from '@/lib/auth/cron-auth';
import { loggers } from '@pagespace/lib/logging/logger-config';
import { errorLogFields } from '@pagespace/lib/logging/error-cause';
import { loadDreamCandidates } from '@/lib/dreams/dream-candidates';
import { selectDreamCandidates } from '@/lib/dreams/dream-schedule';
import { runDream } from '@/lib/dreams/dream-service';

const RUN_BUDGET_MS = 45 * 60 * 1000;

export async function POST(request: Request) {
  const authError = validateSignedCronRequest(request);
  if (authError) return authError;

  const started = Date.now();
  try {
    const candidates = await loadDreamCandidates();
    const due = selectDreamCandidates(candidates, new Date());
    const results = { candidates: candidates.length, due: due.length, succeeded: 0, skipped: 0, failed: 0, deferred: 0 };

    for (const candidate of due) {
      if (Date.now() - started > RUN_BUDGET_MS) {
        results.deferred = due.length - (results.succeeded + results.skipped + results.failed);
        break;
      }
      try {
        const outcome = await runDream({ agentPageId: candidate.agentPageId, ownerId: candidate.ownerId, trigger: 'scheduled' });
        results[outcome.status]++;
      } catch (error) {
        results.failed++;
        loggers.api.error('Dreams cron: dream threw', { agentPageId: candidate.agentPageId, ...errorLogFields(error) });
      }
    }

    loggers.api.info('Dreams cron: complete', results);
    return NextResponse.json({ message: 'Dreams processed', ...results });
  } catch (error) {
    loggers.api.error('Dreams cron: fatal error', errorLogFields(error));
    return NextResponse.json({ error: 'Cron job failed' }, { status: 500 });
  }
}

export async function GET(request: Request) {
  return POST(request);
}
