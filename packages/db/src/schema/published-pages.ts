import { pgTable, text, timestamp, boolean, index, unique } from 'drizzle-orm/pg-core';
import { relations, sql } from 'drizzle-orm';
import { createId } from '@paralleldrive/cuid2';
import { users } from './auth';
import { drives, pages } from './core';
import type { SuspensionKind } from './organizations';

export const publishedPages = pgTable('published_pages', {
  id: text('id').primaryKey().$defaultFn(() => createId()),
  driveId: text('drive_id').notNull().references(() => drives.id, { onDelete: 'cascade' }),
  pageId: text('page_id').notNull().references(() => pages.id, { onDelete: 'cascade' }),
  path: text('path').notNull(),
  artifactKey: text('artifact_key').notNull(),
  // Author-facing per-page SEO overrides (nullable; absence = derive/inherit).
  publishTitle: text('publish_title'),
  publishDescription: text('publish_description'),
  publishOgImageUrl: text('publish_og_image_url'),
  // When true, the page emits robots=noindex and is excluded from the sitemap.
  noindex: boolean('noindex').default(false).notNull(),
  // Canvas pages only: when false, the published artifact skips PageSpace's
  // forced light/dark theme override (renderCanvasDocument's injectThemeBridge)
  // so an author's intentionally single-theme design isn't fought by an
  // injected `dark` class. Defaults true (current behavior) for every page type.
  themeBridgeEnabled: boolean('theme_bridge_enabled').default(true).notNull(),
  // Set by the org's publish-to-web policy (POL-1); the page stays published as it was and is not served while set.
  suspendedByPolicy: text('suspended_by_policy').$type<SuspensionKind>(),
  publishedBy: text('published_by').references(() => users.id, { onDelete: 'set null' }),
  publishedAt: timestamp('published_at', { mode: 'date' }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { mode: 'date' }).notNull().$onUpdate(() => new Date()),
}, (table) => ({
  pageKey: unique('published_pages_page_id_key').on(table.pageId),
  drivePathKey: unique('published_pages_drive_id_path_key').on(table.driveId, table.path),
  driveIdx: index('published_pages_drive_id_idx').on(table.driveId),
  suspendedIdx: index('published_pages_suspended_by_policy_idx').on(table.driveId).where(sql`${table.suspendedByPolicy} IS NOT NULL`),
  pageIdx: index('published_pages_page_id_idx').on(table.pageId),
}));

/**
 * Which page the 404.html stored at an address (a subdomain or a custom host) was made from. Written after the file, in
 * the drive's turn. An address without a row was last written before this table existed.
 */
export const publishedNotFoundFiles = pgTable('published_not_found_files', {
  prefix: text('prefix').primaryKey(),
  driveId: text('drive_id').notNull().references(() => drives.id, { onDelete: 'cascade' }),
  // Null: the generic page. Deliberately no foreign key: a deleted page must not turn into the generic one here while
  // its file is still up.
  pageId: text('page_id'),
  updatedAt: timestamp('updated_at', { mode: 'date' }).notNull().$onUpdate(() => new Date()),
}, (table) => ({
  driveIdx: index('published_not_found_files_drive_id_idx').on(table.driveId),
  pageIdx: index('published_not_found_files_page_id_idx').on(table.pageId),
}));

export const publishedPagesRelations = relations(publishedPages, ({ one }) => ({
  drive: one(drives, { fields: [publishedPages.driveId], references: [drives.id] }),
  page: one(pages, { fields: [publishedPages.pageId], references: [pages.id] }),
  publisher: one(users, { fields: [publishedPages.publishedBy], references: [users.id] }),
}));

export type PublishedPage = typeof publishedPages.$inferSelect;
export type NewPublishedPage = typeof publishedPages.$inferInsert;
