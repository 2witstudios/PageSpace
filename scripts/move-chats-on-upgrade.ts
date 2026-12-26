import 'dotenv/config';
import { describeError } from './lib/backfill-cli';
import { hasWork, runMove, SKIP_REASONS, UsageError, type RunSummary } from './move-global-conversations';

/**
 * The move of assistant chats onto the Imago page as a step of `db:migrate`, for installs that upgrade by themselves
 * (packages/db/src/chat-move-gate.ts says when). By hand, use move-global-conversations.ts.
 *
 * A tenant upgrade stops the app first (scripts/chats-to-move.ts); other installs are told to. A chat in use is waited
 * for all the same, judged by its last sign of life: whatever a stopped app left behind is out of the way after two
 * minutes. If a chat is still left when the time is up, or anything is missing, this exits 1, the migration that needs
 * the move doesn't run, and no service is recreated.
 *
 * The control plane keeps the line that says why (`SAFE_OUTPUT` in tenant-lifecycle.ts): counts and error classes only.
 */

/** Longer than a stopped app's last signs of life count. */
const WAIT_MS = 5 * 60_000;
const POLL_MS = 15_000;

/** Resolves with why the upgrade must stop, or null. */
export async function moveChatsOnUpgrade({ waitMs = WAIT_MS, pollMs = POLL_MS } = {}): Promise<string | null> {
  // Nothing to do, as on a new install, needs no key.
  if (!(await hasWork())) return null;
  const until = Date.now() + waitMs;
  for (;;) {
    const summary = await runMove({ upgrading: true });
    // Nobody chats during the move, so nothing may be missing.
    if (summary.fewer) return `there are fewer chats or messages than before (${summary.before.chats} and ${summary.before.messages} before, ${summary.after.chats} and ${summary.after.messages} after). Look for the cause, and compare with your backup, before you run it again.`;
    // A chat that is on a page already can hold up the migration too, with a summary of the old kind.
    if (summary.left === 0 && summary.oldSummaries === 0 && summary.failed === 0 && summary.stopped === null) return null;
    if (summary.failed > 0 || summary.stopped !== null || Date.now() >= until) return whyLeft(summary);
    console.log(`Waiting for ${summary.left + summary.oldSummaries} chat(s) in use...`);
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
}

function whyLeft({ left, oldSummaries, failed, skipped, stopped }: RunSummary): string {
  const reasons = [...(stopped ? [stopped] : []), `failed ${failed}`, ...SKIP_REASONS.map((reason) => `${reason} ${skipped[reason]}`)];
  const others = oldSummaries > 0 ? ` and ${oldSummaries} other(s) with a summary of the old kind` : '';
  return `${left} chat(s)${others} are left (${reasons.join(', ')}). Each is as it was. Run the upgrade again; what was moved stays moved.`;
}

// Only when run directly. `main` is bun's; @types/node, which scripts/tsconfig.json checks against, lacks it.
if ((import.meta as ImportMeta & { main?: boolean }).main) {
  moveChatsOnUpgrade().then(
    (why) => {
      if (why !== null) console.error(`Moving chats stopped: ${why}`);
      process.exit(why === null ? 0 : 1);
    },
    (error) => {
      console.error(`Moving chats stopped: ${error instanceof UsageError ? error.message : describeError(error)}`);
      process.exit(1);
    },
  );
}
