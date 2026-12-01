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
 * Up to DREAM_CONCURRENCY dreams run at once (the agent_dreams running index
 * keeps any two off one agent). One run stops starting dreams after
 * RUN_BUDGET_MS so it never overlaps the next tick by much; whoever is left is
 * picked up next hour, still inside their night (the window gives four ticks),
 * and a run that defers anyone raises a Sentry alert, so a fleet outgrowing
 * the window is seen rather than silently skipping nights. One owner's failure
 * never stops the others.
 *
 * Security: HMAC-signed cron requests via cron-curl (X-Cron-Timestamp/Nonce/Signature)
 * Trigger via: cron-curl POST http://web:3000/api/cron/dreams
 */

import * as Sentry from '@sentry/nextjs';
import { NextResponse } from 'next/server';
import { validateSignedCronRequest } from '@/lib/auth/cron-auth';
import { loggers } from '@pagespace/lib/logging/logger-config';
import { errorLogFields } from '@pagespace/lib/logging/error-cause';
import { loadDreamCandidates } from '@/lib/dreams/dream-candidates';
import { selectDreamCandidates, type DreamCandidate } from '@/lib/dreams/dream-schedule';
import { runDream } from '@/lib/dreams/dream-service';

const RUN_BUDGET_MS = 45 * 60 * 1000;
const DREAM_CONCURRENCY = 6;
export const maxDuration = 3000;

export async function POST(request: Request) {
  const authError = validateSignedCronRequest(request);
  if (authError) return authError;

  const started = Date.now();
  try {
    const candidates = await loadDreamCandidates();
    const due = selectDreamCandidates(candidates, new Date());
    const results = { candidates: candidates.length, due: due.length, succeeded: 0, skipped: 0, failed: 0, deferred: 0 };

    // A small worker pool over the due list: each worker takes the next candidate until the list or the budget runs out.
    const queue: DreamCandidate[] = [...due];
    const worker = async () => {
      for (let candidate = queue.shift(); candidate; candidate = queue.shift()) {
        if (Date.now() - started > RUN_BUDGET_MS) {
          results.deferred += 1 + queue.length;
          queue.length = 0;
          return;
        }
        try {
          const outcome = await runDream({ agentPageId: candidate.agentPageId, ownerId: candidate.ownerId, trigger: 'scheduled' });
          results[outcome.status]++;
        } catch (error) {
          results.failed++;
          loggers.api.error('Dreams cron: dream threw', { agentPageId: candidate.agentPageId, ...errorLogFields(error) });
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(DREAM_CONCURRENCY, due.length) }, worker));

    if (results.deferred > 0) {
      Sentry.captureMessage('Dreams cron deferred due dreams past its time budget', {
        level: 'warning',
        fingerprint: ['dreams-cron', 'deferred'],
        tags: { check: 'dreams_cron', reason: 'deferred' },
        extra: { ...results },
      });
      loggers.api.warn('Dreams cron: dreams deferred to the next tick', results);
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
