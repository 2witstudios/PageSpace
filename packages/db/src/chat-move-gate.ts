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
 * before it is applied. Null while there is none; then the move runs after the last migration.
 */
export interface ChatMoveGate { onUpgrade: boolean; before: string | null }

export const CHAT_MOVE_GATE: ChatMoveGate = { onUpgrade: false, before: null };

/** Set by both Compose files and nowhere else. Without it, `db:migrate` only migrates. */
export const MOVE_CHATS_ENV = 'MOVE_CHATS_DURING_MIGRATE';

export function movesChats(gate: ChatMoveGate, env: string | undefined): boolean {
  return gate.onUpgrade && env === '1';
}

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
