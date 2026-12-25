/**
 * FEATURE FLAGS — features a PageSpace admin turns on for everyone or for named people.
 *
 * `feature_flags` holds the default for a flag. A row in `feature_flag_user_overrides`
 * decides it for one person and wins over the default. A flag with no row is
 * what the code says for it (`onWhenUnset`): off, unless a feature is meant for everyone
 * until an admin turns it off. The keys a flag may take are fixed in code
 * (`packages/lib/src/feature-flags/flags.ts`), so an unknown key in either table is
 * ignored, never interpreted.
 */
import { pgTable, text, timestamp, boolean, primaryKey, index } from 'drizzle-orm/pg-core';
import { users } from './auth';

export const featureFlags = pgTable('feature_flags', {
  key: text('key').primaryKey(),
  enabledByDefault: boolean('enabled_by_default').default(false).notNull(),
  updatedAt: timestamp('updated_at', { mode: 'date', withTimezone: true }).defaultNow().notNull(),
  /** The admin who last changed the default; a soft reference so an admin's erasure never blocks it. */
  updatedBy: text('updated_by'),
});

export const featureFlagUserOverrides = pgTable(
  'feature_flag_user_overrides',
  {
    flagKey: text('flag_key').notNull(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    enabled: boolean('enabled').notNull(),
    updatedAt: timestamp('updated_at', { mode: 'date', withTimezone: true }).defaultNow().notNull(),
    updatedBy: text('updated_by'),
  },
  (table) => ({
    pk: primaryKey({ columns: [table.flagKey, table.userId] }),
    userIdx: index('feature_flag_user_overrides_user_idx').on(table.userId),
  }),
);

export type FeatureFlagRow = typeof featureFlags.$inferSelect;
export type FeatureFlagUserOverrideRow = typeof featureFlagUserOverrides.$inferSelect;
