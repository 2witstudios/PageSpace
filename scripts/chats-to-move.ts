import 'dotenv/config';
import { getMigrationDb } from '@pagespace/db/db';
import { CHAT_MOVE_GATE, CHATS_LEFT_SQL } from '../packages/db/src/chat-move-gate';
import { describeError } from './lib/backfill-cli';
import { sql } from '@pagespace/db/operators';

/**
 * Whether migrating with this image will move chats, for whoever upgrades a tenant: the app is stopped first then, and
 * only then. Asked before the migrations, so of a database an earlier release left. Reads only.
 *
 * A script of its own: an image without it has nothing to move, and answers by its absence.
 */
export async function chatsToMove(gate = CHAT_MOVE_GATE): Promise<boolean> {
  if (!gate.onUpgrade) return false;
  const { rows: [table] } = await getMigrationDb().execute<{ present: boolean }>(sql`SELECT to_regclass('conversations') IS NOT NULL AS present`);
  if (!table.present) return false;
  const { rows: [chats] } = await getMigrationDb().execute<{ left: boolean }>(sql.raw(CHATS_LEFT_SQL));
  return chats.left;
}

// Only when run directly. `main` is bun's; @types/node, which scripts/tsconfig.json checks against, lacks it.
if ((import.meta as ImportMeta & { main?: boolean }).main) {
  chatsToMove().then(
    (yes) => {
      console.log(`CHATS_TO_MOVE=${yes ? 'yes' : 'no'}`);
      process.exit(0);
    },
    (error) => {
      console.error(`Moving chats stopped: could not ask for chats to move (${describeError(error)})`);
      process.exit(1);
    },
  );
}
