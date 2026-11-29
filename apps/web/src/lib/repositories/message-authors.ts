import { db } from '@pagespace/db/db';
import { eq, inArray } from '@pagespace/db/operators';
import { users } from '@pagespace/db/schema/auth';
import { userProfiles } from '@pagespace/db/schema/members';
import { decryptField, decryptFieldValuesOnce } from '@pagespace/lib/encryption/field-crypto';
import { loggers } from '@pagespace/lib/logging/logger-config';

/**
 * The one name a message's author goes by, wherever a thread shows it: their profile's display
 * name, else their account's (decrypted) name. The same rule the chat turn's `chat:user_message`
 * broadcast and stream-start line use, so a name never changes between the live thread and a
 * reload.
 */
export const authorDisplayName = (profileName: string | null | undefined, accountName: string | null | undefined): string | null =>
  profileName ?? accountName ?? null;

/**
 * Display name and account type for each of these authors, by user id. Names are decrypted once
 * per distinct ciphertext. Best-effort: a failed read answers with no authors, and the messages
 * still name theirs by `userId`.
 */
export async function messageAuthorsById(
  userIds: readonly (string | null | undefined)[],
): Promise<Map<string, { userName: string | null; userAccountType: string | null }>> {
  const ids = [...new Set(userIds.filter((id): id is string => typeof id === 'string' && id !== ''))];
  const authors = new Map<string, { userName: string | null; userAccountType: string | null }>();
  if (ids.length === 0) return authors;
  try {
    const rows = await db
      .select({ id: users.id, name: users.name, accountType: users.accountType, profileName: userProfiles.displayName })
      .from(users)
      .leftJoin(userProfiles, eq(userProfiles.userId, users.id))
      .where(inArray(users.id, ids));
    const nameOf = await decryptFieldValuesOnce(rows.map((row) => row.name));
    for (const row of rows) {
      authors.set(row.id, { userName: authorDisplayName(row.profileName, nameOf(row.name)), userAccountType: row.accountType });
    }
  } catch (error) {
    loggers.ai.warn('messageAuthors: message author lookup failed', {
      error: error instanceof Error ? error.message : 'unknown',
    });
  }
  return authors;
}

/**
 * The name a chat turn's realtime broadcasts carry for the user driving it (`triggeredBy.displayName`,
 * the "X is chatting" line): `authorDisplayName`, else 'Someone'. One home for both turn strategies,
 * so the live thread and every reader agree on the name.
 *
 * `accountName`: the caller's already-decrypted account name, when it holds one (the page turn loaded
 * the user for its credit gate); `undefined` reads and decrypts it here. Never rejects: a failed read
 * falls back like a missing name.
 */
export async function turnActorDisplayName(userId: string, accountName?: string | null): Promise<string> {
  const [profileResult, accountResult] = await Promise.allSettled([
    db.select({ displayName: userProfiles.displayName }).from(userProfiles).where(eq(userProfiles.userId, userId)).limit(1),
    accountName !== undefined
      ? Promise.resolve(accountName)
      : db.select({ name: users.name }).from(users).where(eq(users.id, userId)).limit(1).then(([row]) => decryptField(row?.name ?? null)),
  ]);
  const profileName = profileResult.status === 'fulfilled' ? profileResult.value[0]?.displayName ?? null : null;
  const account = accountResult.status === 'fulfilled' ? accountResult.value : null;
  return authorDisplayName(profileName, account) ?? 'Someone';
}

