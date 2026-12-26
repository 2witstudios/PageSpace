
import { drizzle } from "drizzle-orm/node-postgres";
import { readMigrationFiles } from "drizzle-orm/migrator";
import { getMigrationPool } from "./db";
import { assertOrgFundingCutoverOffline, assertPersonalBillingCutoverOffline } from "./personal-cutover-gate";
import { withMigrationLock } from "./migration-lock";
import { runMigrations } from "./migration-runner";
import { CHAT_MOVE_GATE, CHATS_LEFT_REFUSAL, CHATS_LEFT_SQL, CHATS_LEFT_WARNING, decideChatMove, moveChats, splitMigrations } from "./chat-move-gate";

/**
 * Main-DB migration entrypoint. The per-migration-transaction logic lives in
 * migration-runner.ts (shared with the Admin PG runner, migrate-admin.ts);
 * this shell only binds the main journal: ./drizzle + the 'drizzle' schema.
 *
 * Runs on getMigrationPool(), NOT the app-throttled `db` — migrations run
 * DDL that can legitimately exceed the app pool's statement_timeout/
 * lock_timeout (see getMigrationPool()'s doc comment in db.ts).
 */
async function main() {
  console.log("Running migrations...");
  console.log("DATABASE_URL:", process.env.DATABASE_URL ? "Set" : "Not set");

  const migrations = readMigrationFiles({ migrationsFolder: "drizzle" });
  const { first, rest } = splitMigrations(migrations, CHAT_MOVE_GATE.before, "drizzle");
  const migrationPool = getMigrationPool();

  try {
    await withMigrationLock(migrationPool, console.log, async (client) => {
      const retired = await client.query<{ present: boolean }>(`
        SELECT EXISTS (
          SELECT 1 FROM information_schema.columns
          WHERE table_schema = current_schema() AND table_name = 'users'
            AND column_name = 'subscriptionGrandfathered'
        ) AS present
      `);
      assertPersonalBillingCutoverOffline(retired.rows[0]?.present === true, process.env.BILLING_CUTOVER_OFFLINE);
      const funding = await client.query<{ funding: boolean; subscriptions: boolean }>(`
        SELECT to_regclass('org_subscription_funding') IS NOT NULL AS funding,
               to_regclass('org_subscriptions') IS NOT NULL AS subscriptions
      `);
      const hasOrgSubscriptions = funding.rows[0]?.subscriptions === true
        && ((await client.query(`SELECT 1 FROM org_subscriptions LIMIT 1`)).rowCount ?? 0) > 0;
      assertOrgFundingCutoverOffline(
        { fundingTableExists: funding.rows[0]?.funding === true, hasOrgSubscriptions },
        process.env.BILLING_CUTOVER_OFFLINE,
      );
      const chatMove = decideChatMove(CHAT_MOVE_GATE, process.env);
      if (chatMove === "warn" || chatMove === "refuse") {
        const { rows: [table] } = await client.query<{ present: boolean }>(`SELECT to_regclass('conversations') IS NOT NULL AS present`);
        const left = table?.present === true && (await client.query<{ left: boolean }>(CHATS_LEFT_SQL)).rows[0]?.left === true;
        if (left && chatMove === "refuse") throw new Error(CHATS_LEFT_REFUSAL);
        if (left) console.warn(CHATS_LEFT_WARNING);
      }
      const run = (some: typeof migrations) => runMigrations(
        drizzle(client),
        some,
        { migrationsSchema: "drizzle", migrationsTable: "__drizzle_migrations" },
        console.log,
      );
      await run(first);
      // Under the same lock, so that two upgrades at once don't move beside each other.
      if (chatMove === "move") moveChats();
      if (rest.length > 0) await run(rest);
    });
  } finally {
    await migrationPool.end();
  }

  console.log("Migrations finished.");
  process.exit(0);
}

main().catch((err) => {
  console.error(err);
  // The error begins with the whole SQL of the migration. What the database said comes once more, where it is found.
  if (err instanceof Error && 'cause' in err && err.cause instanceof Error) console.error(`\n${err.cause.message}`);
  process.exit(1);
});
