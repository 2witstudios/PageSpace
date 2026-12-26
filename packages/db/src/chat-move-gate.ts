import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import type { RunnableMigration } from './migration-runner';

/**
 * When an install that upgrades by itself moves its assistant chats without a page onto the Imago page
 * (scripts/move-chats-on-upgrade.ts).
 *
 * `onUpgrade` is true from the release whose web app no longer has such chats, and not before.
 * scripts/__tests__/move-chats-on-upgrade.test.ts compares it with the code, so neither can change alone.
 * `before` is the journal tag of the migration after which the database refuses them: the move runs once everything
 * before it is applied. That one also stops by itself, with what to do, if a chat is left.
 *
 * An install that skips releases runs the move of the NEW release on tables that lack every migration from `before` on.
 * So a later migration that adds a column to a table the move reads or writes makes it fail there: nothing is lost, but
 * the upgrade stops. Such a migration has to come with a minimum version in infrastructure/UPGRADE.md. Which tables those
 * are is in the code only: scripts/move-global-conversations.ts, and what makes a missing Home drive or Imago page for
 * it, packages/lib/src/onboarding/home-drive.ts and packages/lib/src/agents/provision-imago-agents.ts.
 */
export interface ChatMoveGate { onUpgrade: boolean; before: string | null }

export const CHAT_MOVE_GATE: ChatMoveGate = { onUpgrade: true, before: '0422_jittery_blockbuster' };

/** Set by both Compose files and nowhere else. */
export const MOVE_CHATS_ENV = 'MOVE_CHATS_DURING_MIGRATE';
/** Set by the deploy workflow and nowhere else: there a person moves the chats. It wins over the other one. */
export const MOVED_BY_HAND_ENV = 'CHATS_MOVED_BY_HAND';

export const CHATS_LEFT_SQL = `SELECT EXISTS (SELECT 1 FROM conversations WHERE type = 'global') AS left`;

/**
 * What `db:migrate` does about chats without a page. 'refuse' is for whoever set neither variable, such as an install
 * with an older Compose file: going on would leave its chats where the app no longer shows them.
 */
export function decideChatMove(gate: ChatMoveGate, env: Record<string, string | undefined>): 'nothing' | 'move' | 'warn' | 'refuse' {
  if (!gate.onUpgrade) return 'nothing';
  if (env[MOVED_BY_HAND_ENV] === 'true') return 'warn';
  return env[MOVE_CHATS_ENV] === '1' ? 'move' : 'refuse';
}

export const CHATS_LEFT_WARNING = 'WARNING: this database still has chats without a page, and this release does not show them. Move them now.';
/** The control plane keeps this line (`SAFE_OUTPUT` in tenant-lifecycle.ts). */
export const CHATS_LEFT_REFUSAL =
  `Moving chats stopped: this database has chats without a page, and nothing here moves them. Nothing was migrated. ` +
  `Update the Compose file to this release, which sets ${MOVE_CHATS_ENV}=1, and stop the app while it runs. ` +
  `Without our Compose files, stop the app, set ENCRYPTION_KEY to the one it uses, and run ${MOVE_CHATS_ENV}=1 bun run db:migrate. See infrastructure/UPGRADE.md.`;

/** The migrations up to the one tagged `before`, and from it on. */
export function splitMigrations<T extends RunnableMigration>(
  migrations: T[],
  before: string | null,
  migrationsFolder: string,
): { first: T[]; rest: T[] } {
  if (before === null) return { first: migrations, rest: [] };
  const { entries } = JSON.parse(readFileSync(join(migrationsFolder, 'meta/_journal.json'), 'utf8')) as { entries: { tag: string; when: number }[] };
  const when = entries.find((entry) => entry.tag === before)?.when;
  const at = migrations.findIndex((migration) => migration.folderMillis === when);
  if (at === -1) throw new Error(`Migration "${before}" is not in the journal`);
  return { first: migrations.slice(0, at), rest: migrations.slice(at) };
}

/** A process of its own: the move needs @pagespace/lib, which depends on this package. Its output goes with this one's. */
export function moveChats(): void {
  const { status, error } = spawnSync('bun', ['scripts/move-chats-on-upgrade.ts'], { cwd: join(process.cwd(), '../..'), stdio: 'inherit' });
  if (error) throw error;
  if (status !== 0) throw new Error('The chats could not all be moved, see above. The migrations that need it were not run.');
}
