import 'server-only';

import { loggers } from '@pagespace/lib/logging/logger-config';
import { isUniqueViolation } from '@pagespace/lib/services/subdomain-allocation';
import { allocatePublishSubdomain } from '@pagespace/lib/services/drive-service';
import { slugify } from '@pagespace/lib/utils/utils';
import { validatePublishSubdomain, normalizeSubdomain } from '@pagespace/lib/validators/subdomain';
import { db } from '@pagespace/db/db';
import { throwIfLockLost } from '@pagespace/db/advisory-lock';
import { eq, and, ne, or, inArray, isNotNull } from '@pagespace/db/operators';
import { pages, drives } from '@pagespace/db/schema/core';
import { publishedPages } from '@pagespace/db/schema/published-pages';
import { customDomains } from '@pagespace/db/schema/custom-domains';
import { isHomeDrive } from '@pagespace/lib/services/drive-guards';
import { resolvePublishedMeta } from '@pagespace/lib/canvas/resolve-published-meta';
import { isPublishablePageType, getPublishablePageTypes } from '@pagespace/lib/content/page-types.config';
import { PageType } from '@pagespace/lib/utils/enums';
import { neutralizeDashboardLinks } from '@pagespace/lib/publish/neutralize-dashboard-links';
import { marked } from 'marked';
import { renderPublishedPage, renderPublishedDocument, renderPublishedCode, renderPublishedSheet } from './render-published';
import { readSheetDocument } from '@pagespace/lib/sheets/store';
import {
  buildPublishedKey,
  buildSiteFileKey,
  putPublishedArtifact,
  putPublishedSiteFile,
  publishedArtifactExists,
  readPublishedArtifact,
  deletePublishedArtifact,
  copyPublishedArtifact,
  isPublishConfigured,
  getPublishAssetBaseUrl,
  createPublishedObjectStoreOrEmpty,
} from './published-storage';
import { PublishError } from './publish-error';
import { readdressArtifact } from './readdress-artifact';
import { mayPublishPage, type Publisher } from './can-publish';
import { chosenNotFoundPages, notFoundFileSource, recordNotFoundCopy, recordNotFoundFile } from './not-found-files';
import { withSiteLock } from './site-lock';
import { rewriteCanvasAssets, rewriteInterPageLinksForDrive, extractAndStripOgMeta, type OgMeta } from './asset-pipeline';
import { buildRobotsTxt, buildSitemapXml, buildNotFoundHtml, resolveFaviconTags } from '@pagespace/lib/canvas/site-files';
import { PUBLISH_HOST, resolvePrimaryPublishedHost } from '@pagespace/lib/canvas/primary-host';
import { mirrorPublishedPageToHosts, mirror404ToHosts, getActiveDomainRecords, deletePageFromCustomHosts, setHomeRootOnCustomHosts, type RenderDomainNotFoundOverride } from './custom-domain-mirror';
import { checkOrgActive } from '@pagespace/lib/organizations/status';
import { PUBLISH_CLOSING, isDriveClosing } from '@pagespace/lib/organizations/published-visibility';
import { getOrgPolicies } from '@pagespace/lib/organizations/policy-reader';
import { publishingDecision } from '@pagespace/lib/organizations/sharing-decisions';
import {
  PublishHeldError,
  PublishHiddenError,
  assertPrefixWritable,
  isDriveSiteHeld,
  resolvePrefixOwner,
} from '@pagespace/lib/organizations/published-visibility';
import { PARKED_PREFIX, PUBLISHED_PREFIX, movePrefix } from '@pagespace/lib/organizations/published-visibility-core';
import type { AccessActor } from '@pagespace/lib/permissions/access-actor';

export { PUBLISH_HOST };
const FAVICON_BASE_URL = 'https://pagespace.ai';

export { PublishError };

/**
 * SEAT-9 and POL-4: publishing from an org drive is an org-only capability, and the org may turn it off. A lapsed org's drive
 * cannot publish or re-publish (402 with the SEAT-9 message); what is already published
 * stays up and can be unpublished — nothing is deleted. A personal drive has no org.
 */
async function assertOrgMayPublish(orgId: string | null | undefined): Promise<void> {
  if (!orgId) return;
  const active = await checkOrgActive(orgId);
  if (!active.ok) throw new PublishError(active.message, active.status);
  // POL-4: the org's publishing policy, read now (no cache). Off refuses a publish or a subdomain change with
  // the policy's own message; what is already published is paused in the bucket, never deleted.
  const decision = publishingDecision(await getOrgPolicies(orgId));
  if (!decision.ok) throw new PublishError(decision.message, decision.status);
}

/**
 * Canonicalize a caller-supplied publish path so the value stored in
 * `published_pages.path` is exactly the value that `buildPublishedKey` derives
 * the storage key from. Each segment is slugified (lowercased, special chars
 * dropped) and empty/dot segments are removed, making the result a fixed point
 * of the storage-layer `sanitizePath`. Without this, inputs like `Foo`/`foo` or
 * `a/../b`/`b` reserve distinct `(driveId, path)` rows while targeting the same
 * artifact key, letting a later publish overwrite an earlier page's public site.
 */
function normalizePublishPath(raw: string): string {
  return raw
    .split('/')
    .map((segment) => slugify(segment))
    .filter(Boolean)
    .join('/');
}

export interface PublishCanvasPageInput {
  /** Page ID to publish. Must be a CANVAS page. */
  pageId: string;
  /** Drive that owns the page. Resolved by caller. */
  driveId: string;
  /** Who is publishing: the asset checks run as this credential; its user is published_pages.publishedBy. */
  actor: AccessActor;
  /** The publisher's own access. Given, a publish that sets the drive's first address also puts up the 404 pages chosen before. */
  canEdit?: Publisher['canEdit'];
  /** Explicit path override. When omitted, derived from page title → pageId fallback. */
  path?: string;
 /**
   * Explicit subdomain override. When omitted, the drive's existing publishSubdomain is used
   * (or a new one is allocated from the drive slug).
   */
  subdomain?: string;
  /**
   * Author SEO override: page `<title>` / `og:title`. Empty string clears a
   * previously-persisted override; `undefined` leaves the persisted value intact.
   */
  title?: string;
  /**
   * Author SEO override: meta + social description. Empty string clears; an
   * `undefined` leaves the persisted value intact.
   */
  description?: string;
  /**
   * Author SEO override: social preview image URL. Empty string clears; an
   * `undefined` leaves the persisted value intact.
   */
  ogImageUrl?: string;
  /**
   * When true, the published page emits `<meta name="robots" content="noindex">`
   * and is excluded from the sitemap. Persisted on `published_pages.noindex`.
   * `undefined` leaves the persisted value intact (defaults to indexable).
   */
  noindex?: boolean;
  /**
   * Canvas pages only: when false, the published artifact skips PageSpace's
   * forced light/dark theme override so an author's intentionally
   * single-theme design isn't fought by an injected `dark` class. Ignored for
   * other publishable page types. `undefined` leaves the persisted value
   * intact (defaults to `true`, matching prior always-on behavior).
   */
  themeBridgeEnabled?: boolean;
}

export interface PublishCanvasPageResult {
  /** Primary public URL — the subdomain root for the home page, else the slug URL. */
  url: string;
  subdomain: string;
  /** The published_pages.path (slug). The home page is also served at the root. */
  path: string;
  /** True when this page is the drive's home page (also mirrored to the root). */
  isHomePage: boolean;
  /**
   * Effective author SEO overrides as persisted (after merging `input`'s
   * partial overrides with whatever was already stored). Callers that resolve
   * `ogImageUrl` from an uploaded file id should read it back from here rather
   * than caching their own request payload — the request may carry a blank
   * placeholder for a value the server just resolved to a real CDN URL.
   */
  title: string | null;
  description: string | null;
  ogImageUrl: string | null;
  noindex: boolean;
  themeBridgeEnabled: boolean;
  /**
   * File (page) IDs referenced by the page that were NOT published: the publish
   * gate held them, or their copy failed. Their references stay private, so they
   * won't load for visitors. IDs only, never a URL or a reason; the UI shows a
   * neutral "some files couldn't be published".
   */
  heldAssets: string[];
}

/** Final SEO/head fields threaded into whichever type-specific renderer `preparePublishContent` selects. */
interface PublishRenderArgs {
  title?: string;
  assetBaseUrl?: string;
  faviconHref?: string;
  faviconBaseUrl?: string;
  pageUrl?: string;
  ogImageUrl?: string;
  ogDescription?: string;
  description?: string;
  robots?: string;
  formActionOrigin?: string;
  /** CANVAS only — see `PublishCanvasPageInput.themeBridgeEnabled`. Silently
   *  unused by the other page types' renderers, same as `formActionOrigin`. */
  injectThemeBridge?: boolean;
}

interface PreparedPublishContent {
  /** Meta the author embedded in the page body (canvas/document only — empty for CODE/SHEET). */
  meta: OgMeta;
  /** Text used as the last-resort source for a derived meta description. */
  body: string;
  /** Renders the final standalone document once SEO fields are resolved. */
  render: (args: PublishRenderArgs) => string;
  /** File IDs the asset rewrite could not publish (see `PublishCanvasPageResult.heldAssets`). */
  heldAssets: string[];
}

/**
 * Per-page-type content pipeline shared by `publishCanvasPage` and
 * `renderNotFoundPageHtml`. CANVAS and DOCUMENT content is HTML: assets and
 * inter-page links are rewritten and embedded OG meta is extracted from it
 * (DOCUMENT additionally converts markdown and neutralizes leftover dashboard
 * links). CODE and SHEET content is not HTML (a raw code string / serialized
 * sheet JSON) — it carries no embedded meta and needs none of the HTML
 * rewriting steps, so it passes straight to its renderer.
 */
async function preparePublishContent(params: {
  type: PageType;
  content: string | null;
  contentMode: 'html' | 'markdown';
  driveId: string;
  subdomain: string;
  homePageId: string | null;
  currentPageId: string;
  currentPath: string;
  actor: AccessActor;
  /**
   * Mirrors `pages.siteMode`. CANVAS only — the DOCUMENT/CODE/SHEET pipelines
   * pass an explicit stricter `cspOverride`, which wins regardless.
   */
  siteMode?: boolean;
}): Promise<PreparedPublishContent> {
  const { type, content, contentMode, driveId, subdomain, homePageId, currentPageId, currentPath, actor, siteMode } = params;

  switch (type) {
    case PageType.CANVAS: {
      const { html: assetHtml, heldAssets } = await rewriteCanvasAssets({ html: content ?? '', actor, db });
      const { html: rewrittenHtml } = await rewriteInterPageLinksForDrive({
        html: assetHtml, driveId, subdomain, homePageId, currentPageId, currentPath, db,
      });
      const { meta, html: bodyHtml } = extractAndStripOgMeta(rewrittenHtml);
      return { meta, body: bodyHtml, heldAssets, render: (args) => renderPublishedPage({ html: bodyHtml, siteMode, ...args }) };
    }
    case PageType.DOCUMENT: {
      const rawHtml = contentMode === 'markdown' ? await marked.parse(content ?? '') : (content ?? '');
      const { html: assetHtml, heldAssets } = await rewriteCanvasAssets({ html: rawHtml, actor, db });
      const { html: rewrittenHtml } = await rewriteInterPageLinksForDrive({
        html: assetHtml, driveId, subdomain, homePageId, currentPageId, currentPath, db,
      });
      const neutralizedHtml = neutralizeDashboardLinks(rewrittenHtml);
      const { meta, html: bodyHtml } = extractAndStripOgMeta(neutralizedHtml);
      return { meta, body: bodyHtml, heldAssets, render: (args) => renderPublishedDocument({ html: bodyHtml, ...args }) };
    }
    case PageType.CODE:
      // `body` (not the rendered `code`) feeds deriveDescription's fallback
      // meta description when the author sets none — raw source isn't prose,
      // and deriveDescription's HTML-tag stripping (`/<[^>]+>/g`) would mangle
      // generics/comparisons in it, so leave it empty like SHEET's non-prose
      // content (an empty derived description, same accepted tradeoff).
      return { meta: {}, body: '', heldAssets: [], render: (args) => renderPublishedCode({ code: content ?? '', ...args }) };
    case PageType.SHEET: {
      // From rows, with the document column as the fallback for a sheet that
      // has not been materialised yet. Publishing `content` directly would
      // render a blank grid for every migrated sheet.
      const serialized = (await readSheetDocument(currentPageId)) ?? content ?? '';
      return { meta: {}, body: '', heldAssets: [], render: (args) => renderPublishedSheet({ serializedContent: serialized, ...args }) };
    }
    default:
      throw new PublishError(`Cannot publish page type: ${type}`, 400);
  }
}

/**
 * Core publishing logic shared by the per-page publish route and the drive
 * home-page auto-publish. Handles subdomain resolution, per-type content
 * rendering, OG meta, S3 artifact upload, and published_pages DB upsert.
 *
 * Auth and permission checks are the caller's responsibility.
 */
export async function publishCanvasPage(input: PublishCanvasPageInput): Promise<PublishCanvasPageResult> {
  // The page is rendered for the site's address, which may change before it is written: then it is rendered again.
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const result = await publishAtCurrentAddress(input);
    if (result !== 'address-changed') return result;
  }
  throw new PublishError('This site is being updated. Try again in a moment.', 409);
}

/** The addresses a rendered page carries; null before the drive has a subdomain. */
async function siteAddress(driveId: string): Promise<{ subdomain: string; primaryHost: string } | null> {
  const drive = await db.query.drives.findFirst({ where: eq(drives.id, driveId), columns: { publishSubdomain: true } });
  if (!drive?.publishSubdomain) return null;
  const subdomain = drive.publishSubdomain;
  const activeDomains = await getActiveDomainRecords(driveId);
  return { subdomain, primaryHost: resolvePrimaryPublishedHost({ subdomain, publishHost: PUBLISH_HOST, activeDomains }) };
}

async function publishAtCurrentAddress(input: PublishCanvasPageInput): Promise<PublishCanvasPageResult | 'address-changed'> {
  const { pageId, driveId, actor } = input;
  const userId = actor.userId;

  // ------------------------------------------------------------------
  // 1. Load page (must be a publishable type)
  // ------------------------------------------------------------------
  const page = await db.query.pages.findFirst({
    where: eq(pages.id, pageId),
    columns: { id: true, type: true, title: true, content: true, contentMode: true, driveId: true, siteMode: true, isTrashed: true },
  });

  if (!page || page.isTrashed) {
    throw new PublishError('Page not found', 404);
  }

  if (!isPublishablePageType(page.type as PageType)) {
    throw new PublishError('This page type cannot be published', 400);
  }

  // The page must actually live in the drive whose subdomain we are about to
  // resolve and reserve under. Otherwise a mismatched caller could publish one
  // drive's page under another drive's subdomain, and the path-collision
  // constraint would apply to the wrong drive.
  if (page.driveId !== driveId) {
    throw new PublishError('Page not found', 404);
  }

  // ------------------------------------------------------------------
  // 2. Load drive (resolve subdomain)
  // ------------------------------------------------------------------
  const drive = await db.query.drives.findFirst({
    where: eq(drives.id, driveId),
    columns: { id: true, slug: true, publishSubdomain: true, kind: true, homePageId: true, publishDefaultOgImageUrl: true, publishFaviconUrl: true, orgId: true },
  });

  if (!drive) {
    throw new PublishError('Drive not found', 404);
  }

  if (isHomeDrive(drive)) {
    throw new PublishError('Cannot publish from a Home drive', 403);
  }

  await assertOrgMayPublish(drive.orgId);
  // Every write into the site refuses this too; asked here first, before a publish record is made.
  if (await isDriveClosing(drive.id)) throw new PublishError(PUBLISH_CLOSING, 403);

  // Resolve the drive's publish subdomain. The subdomain is a property of the
  // DRIVE, never of an individual publish request: once allocated it is always
  // reused. A caller-supplied `subdomain` is only a *candidate* for the drive's
  // first allocation. `allocatePublishSubdomain` normalizes the candidate and
  // auto-resolves reserved / already-taken / malformed values to a unique slug
  // (pagespace -> pagespace-2, acme -> acme-3, …) rather than erroring — the same
  // race-safe allocator used by drive creation. It is idempotent (returns the
  // existing subdomain when one is set), so a caller can never overwrite another
  // drive's subdomain or publish under a reserved one.
  let subdomain = drive.publishSubdomain;
  if (!subdomain) {
    subdomain = await allocatePublishSubdomain(drive.id, input.subdomain ?? drive.slug);
    if (input.canEdit) await publishChosenNotFoundPages(driveId, { actor, canEdit: input.canEdit }, regeneratePublishedSiteFiles);
  }

  // ------------------------------------------------------------------
  // 3. Resolve path
  // ------------------------------------------------------------------
  // Every page publishes at a non-empty slug path. The subdomain root ('') is
  // never a directly-publishable path — it is reserved for the drive's home page
  // and written as a mirror below, so an arbitrary page can't claim the root.
  // Explicit paths are canonicalized so the DB row and storage key agree (a
  // value that canonicalizes to empty falls back to the page id).
  const isHomePage = drive.homePageId === pageId;
  const path =
    input.path === undefined
      ? slugify(page.title ?? '') || pageId
      : normalizePublishPath(input.path) || pageId;

  // ------------------------------------------------------------------
  // 4. Per-type content pipeline: rewrite assets/links + extract embedded meta
  // ------------------------------------------------------------------
  // Rewriting page→page links to their public published URLs makes navigation
  // between published pages work on the subdomain site (drive-scoped;
  // unpublished / out-of-drive targets are left unchanged).
  const prepared = await preparePublishContent({
    type: page.type as PageType,
    content: page.content,
    contentMode: page.contentMode,
    driveId,
    subdomain,
    homePageId: drive.homePageId,
    currentPageId: pageId,
    currentPath: path,
    actor,
    siteMode: page.siteMode,
  });
  const { meta, body: bodyHtml } = prepared;
  const assetBaseUrl = getPublishAssetBaseUrl();

  // ------------------------------------------------------------------
  // 4b. Resolve effective SEO overrides
  // ------------------------------------------------------------------
  // Load any persisted per-page overrides. A publish call only carries override fields that the caller chose
  // to change: an `undefined` field preserves the persisted value, an empty
  // string clears it, a non-empty string sets it. This keeps republish paths
  // that pass no overrides (e.g. home-page auto-republish) from wiping the
  // author's settings.
  const existing = await db.query.publishedPages.findFirst({
    where: eq(publishedPages.pageId, pageId),
    columns: {
      publishTitle: true,
      publishDescription: true,
      publishOgImageUrl: true,
      noindex: true,
      themeBridgeEnabled: true,
    },
  });

  const mergeOverride = (next: string | undefined, persisted: string | null): string | null =>
    next === undefined ? persisted : next.trim() || null;

  const effectiveTitle = mergeOverride(input.title, existing?.publishTitle ?? null);
  const effectiveDescription = mergeOverride(input.description, existing?.publishDescription ?? null);
  const effectiveOgImageUrl = mergeOverride(input.ogImageUrl, existing?.publishOgImageUrl ?? null);
  const effectiveNoindex = input.noindex === undefined ? existing?.noindex ?? false : input.noindex;
  const effectiveThemeBridgeEnabled =
    input.themeBridgeEnabled === undefined ? existing?.themeBridgeEnabled ?? true : input.themeBridgeEnabled;

  // Resolve the drive's primary published host. When an active custom domain
  // exists it is the primary; otherwise we fall back to the subdomain. All
  // copies (subdomain + every custom host mirror) embed the same canonical URL
  // pointing at the primary host, so search-engine ranking signals converge on
  // the customer's own domain.
  const activeDomains = await getActiveDomainRecords(driveId);
  const primaryHost = resolvePrimaryPublishedHost({ subdomain, publishHost: PUBLISH_HOST, activeDomains });

  const rootUrl = `https://${primaryHost}/`;
  const publishedUrl = `https://${primaryHost}/${path}`;
  // The canonical/OG/JSON-LD URL is the page's PRIMARY public URL. For the home
  // page that is the site root (the same artifact is also mirrored there),
  // not the secondary slug path — using the slug would make the root page
  // canonicalize itself away to `/<slug>`. Other pages are canonical at their
  // slug. The SEO description prefers the author's og:description, falling back
  // to text derived from the page content; robots defaults to indexable.
  const canonicalUrl = isHomePage ? rootUrl : publishedUrl;
  // Resolve the effective metadata through the pure precedence resolver:
  // canvas code → per-page override → drive default (image) / derived (text).
  const resolvedMeta = resolvePublishedMeta({
    override: { title: effectiveTitle, description: effectiveDescription, ogImageUrl: effectiveOgImageUrl },
    noindex: effectiveNoindex,
    pageTitle: page.title,
    canvasMeta: {
      ogTitle: meta.ogTitle,
      ogImageUrl: meta.ogImageUrl,
      ogDescription: meta.ogDescription,
      title: meta.title,
      description: meta.description,
    },
    driveDefaultOgImageUrl: drive.publishDefaultOgImageUrl,
    body: bodyHtml,
  });
  const favicon = resolveFaviconTags(meta.faviconHref, drive.publishFaviconUrl, FAVICON_BASE_URL);
  const formActionOrigin = process.env.WEB_APP_URL || process.env.NEXT_PUBLIC_APP_URL;
  if (!formActionOrigin) {
    loggers.api.warn(
      'Neither WEB_APP_URL nor NEXT_PUBLIC_APP_URL is set — published Canvas forms will be blocked (form-action \'none\')',
      { pageId: page.id, driveId: drive.id }
    );
  }

  const html = prepared.render({
    title: resolvedMeta.title,
    assetBaseUrl,
    faviconHref: favicon.faviconHref,
    faviconBaseUrl: favicon.faviconBaseUrl,
    pageUrl: canonicalUrl,
    ogImageUrl: resolvedMeta.ogImageUrl,
    ogDescription: resolvedMeta.description,
    description: resolvedMeta.description,
    robots: resolvedMeta.robots,
    formActionOrigin,
    injectThemeBridge: effectiveThemeBridgeEnabled,
  });
  const key = buildPublishedKey(subdomain, path);

  let left = null as LeftCopy | null;

  // Written in turn with the drive's other publishes, unpublishes and address changes.
  const result = await withSiteLock<PublishCanvasPageResult | 'address-changed'>(driveId, async (signal) => {
    const current = await siteAddress(driveId);
    if (current?.subdomain !== subdomain || current.primaryHost !== primaryHost) return 'address-changed';
    throwIfLockLost(signal, 'publishing a page');

    // Where the page is published now: another publish of it may have moved it while this one waited.
    const previous = await db.query.publishedPages.findFirst({
      where: eq(publishedPages.pageId, pageId),
      columns: { artifactKey: true, driveId: true, path: true, publishedBy: true, updatedAt: true },
    });
    const firstHere = previous?.driveId !== driveId;

    // ------------------------------------------------------------------
    // 6. Upsert published_pages row
    // ------------------------------------------------------------------
    // Reserve the (driveId, path) row + artifact key BEFORE the upload so a path
    // collision is detected before any storage write. The SEO overrides are NOT
    // written here: they are committed in step 9 only after the artifact upload
    // succeeds, so a failed upload never leaves the DB advertising metadata the
    // live artifact doesn't yet carry. (On first insert the override columns take
    // their defaults — null / noindex=false — until step 9 sets the real values.)
    //
    // The page is held while the row is written. A page moved to the trash before is refused; one moved there after
    // has its row by then, so the unpublish that goes with the trash finds it and waits for this publish to finish.
    try {
      await db.transaction(async (tx) => {
        const [current] = await tx.select({ isTrashed: pages.isTrashed }).from(pages).where(eq(pages.id, pageId)).for('share');
        if (!current || current.isTrashed) throw new PublishError('Page not found', 404);
        await tx
          .insert(publishedPages)
          .values({
            driveId: page.driveId,
            pageId,
            path,
            artifactKey: key,
            publishedBy: userId,
            updatedAt: new Date(),
          })
          .onConflictDoUpdate({
            target: publishedPages.pageId,
            set: {
              // The page may have been published from another drive before.
              driveId: page.driveId,
              path,
              artifactKey: key,
              publishedBy: userId,
            },
          });
      });
    } catch (err) {
      if (isUniqueViolation(err)) {
        throw new PublishError('Another page is already published at that path; choose a different path', 409);
      }
      throw err;
    }

    // ------------------------------------------------------------------
    // 7. Upload artifact (slug path)
    // ------------------------------------------------------------------
    try {
      await putPublishedArtifact({ subdomain, path, html });
    } catch (err) {
      if (firstHere) await undoFirstPublish({ pageId, keys: [key], previous });
      throw err;
    }

    // ------------------------------------------------------------------
    // 8. Mirror the home page to the subdomain root
    // ------------------------------------------------------------------
    // The drive's home page is its "index": serve it at `<sub>.pagespace.site/`
    // in addition to its slug path. The root artifact key is stable
    // (`published/<sub>/index.html`), so a later home-page publish overwrites it
    // in place; it is removed when the home page is unpublished.
    if (isHomePage) {
      try {
        await putPublishedArtifact({ subdomain, path: '', html });
      } catch (err) {
        if (firstHere) await undoFirstPublish({ pageId, keys: [key, buildPublishedKey(subdomain, '')], previous });
        throw err;
      }
    }

    // ------------------------------------------------------------------
    // 9. Commit SEO overrides + advance updatedAt + cleanup stale artifact
    // ------------------------------------------------------------------
    // The artifact carrying this metadata is now live, so persist the resolved
    // SEO overrides together with the updatedAt advance. Doing it here (post-upload)
    // keeps the DB consistent with what is actually served: a failed upload above
    // returns before this line, leaving the row's previous overrides intact.
    await db
      .update(publishedPages)
      .set({
        publishTitle: effectiveTitle,
        publishDescription: effectiveDescription,
        publishOgImageUrl: effectiveOgImageUrl,
        noindex: effectiveNoindex,
        themeBridgeEnabled: effectiveThemeBridgeEnabled,
        updatedAt: new Date(),
      })
      .where(eq(publishedPages.pageId, pageId));

    if (previous && previous.driveId !== driveId) {
      left = previous;
    } else if (previous) {
      if (previous.artifactKey !== key) await deleteOldCopy(previous.artifactKey, pageId, subdomain);
      if (previous.path !== path) {
        // Step 11 writes the roots again, so they stay up in between.
        await deletePageFromCustomHosts({ driveId, pageId, path: previous.path, isHomePage: false, keepRoots: true });
      }
    }

    // ------------------------------------------------------------------
    // 10. Regenerate the drive's site-level files (robots / sitemap / 404)
    // ------------------------------------------------------------------
    // The published page is already live and the DB is committed, so a failure to
    // refresh the crawl files must not roll back the publish — log and move on.
    // The next publish/unpublish regenerates them.
    await regenerateSiteFilesInTurn(driveId, { pageId, actor });

    // ------------------------------------------------------------------
    // 11. Mirror artifacts to active custom-domain host prefixes (best-effort)
    // ------------------------------------------------------------------
    // For every active custom domain on this drive, copy the newly-written
    // subdomain artifacts (slug + root when home page) to the matching host
    // prefix so Caddy can serve them there immediately.
    await mirrorPublishedPageToHosts({ driveId, subdomain, path, pageId, homePageId: drive.homePageId });

    // Return the PRIMARY host URL (custom domain when one is active/selected,
    // otherwise the pagespace.site subdomain) so the publish control displays and
    // copies the branded link visitors should land on. This is the same canonical
    // host baked into the rendered HTML above — `rootUrl`/`publishedUrl`.
    const responseUrl = isHomePage ? rootUrl : publishedUrl;
    return {
      url: responseUrl,
      subdomain,
      path,
      isHomePage,
      title: effectiveTitle,
      description: effectiveDescription,
      ogImageUrl: effectiveOgImageUrl,
      noindex: effectiveNoindex,
      themeBridgeEnabled: effectiveThemeBridgeEnabled,
      heldAssets: prepared.heldAssets,
    };
  });

  // After this drive's lock is released: two pages changing places would otherwise wait for each other.
  if (left) await clearLeftDrive(pageId, left);
  return result;
}

/**
 * Bring every published page in a drive to the drive's CURRENT address: its publish subdomain and its primary host.
 *
 * Call this after either changes. Each page keeps the document its author published (`readdressArtifact`), at its
 * existing `published_pages.path`; edits made since stay unpublished, and the publish keeps its date and author.
 *
 * Per-page failures are logged, not thrown — a partial refresh beats none, and the next publish of a failed page
 * picks up the current address. No-op when publishing is unconfigured. Returns the number of pages now at the
 * current address, counting one that was unpublished meanwhile; 0 for a site that is on hold.
 */
export async function republishDriveCanonical(driveId: string): Promise<number> {
  if (!isPublishConfigured()) return 0;
  return withSiteLock(driveId, async (signal) => {
    // A site that is on hold stays as it is.
    if (await isDriveSiteHeld(driveId)) return 0;
    const site = await loadPublishedSite(driveId);
    if (!site) return 0;

    let refreshed = 0;
    for (const row of site.rows) {
      try {
        await assertOrgMayPublish(site.orgId);
        throwIfLockLost(signal, 'updating a published page');
        if (!(await copyToAddress(site, row))) throw new Error('The published page has no stored file');
        await finishAtAddress(site, row, await pointRowAtAddress(db, site, row));
        refreshed += 1;
      } catch (err) {
        loggers.api.warn('Failed to bring published page to the current address', {
          driveId,
          pageId: row.pageId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    if (refreshed > 0) await regenerateSiteFilesInTurn(driveId);
    return refreshed;
  });
}

type PublishedRow = Pick<typeof publishedPages.$inferSelect, 'pageId' | 'path' | 'artifactKey' | 'updatedAt'>;

interface PublishedSite {
  driveId: string;
  orgId: string | null;
  subdomain: string;
  primaryHost: string;
  homePageId: string | null;
  rows: PublishedRow[];
}

/** A drive's published pages and its CURRENT address; null while it has no subdomain. */
async function loadPublishedSite(driveId: string): Promise<PublishedSite | null> {
  const drive = await db.query.drives.findFirst({
    where: eq(drives.id, driveId),
    columns: { publishSubdomain: true, homePageId: true, orgId: true },
  });
  const address = await siteAddress(driveId);
  if (!drive || !address) return null;
  // eslint-disable-next-line no-restricted-syntax -- pre-existing unbounded findMany, not fixed by Phase 8 (PageSpace epic j44e35jwzlhr54fbmruk3k4i follow-up)
  const rows = await db.query.publishedPages.findMany({
    where: eq(publishedPages.driveId, driveId),
    columns: { pageId: true, path: true, artifactKey: true, updatedAt: true },
  });
  return { driveId, orgId: drive.orgId, homePageId: drive.homePageId, ...address, rows };
}

/** The keys a page is stored at under a site's address: its path, and the root when it is the home page. */
const keysAtAddress = (site: PublishedSite, row: PublishedRow): string[] => [
  buildPublishedKey(site.subdomain, row.path),
  ...(site.homePageId === row.pageId ? [buildPublishedKey(site.subdomain, '')] : []),
];

/**
 * Write a published page's stored document at the site's address. The file it came from, and its row, stay as they
 * are. False when the page has no stored file, so there is nothing to write.
 */
async function copyToAddress(site: PublishedSite, row: PublishedRow): Promise<boolean> {
  const { subdomain, primaryHost, homePageId } = site;
  const stored = await readPublishedArtifact(row.artifactKey);
  if (stored === null) return false;
  const isHomePage = homePageId === row.pageId;
  // `published/<subdomain>/...`: the subdomain it was published under.
  const publishedUnder = row.artifactKey.split('/')[1];
  const html = readdressArtifact(stored, {
    canonicalUrl: isHomePage ? `https://${primaryHost}/` : `https://${primaryHost}/${row.path}`,
    from: `https://${publishedUnder}.${PUBLISH_HOST}`,
    to: `https://${subdomain}.${PUBLISH_HOST}`,
  });
  await putPublishedArtifact({ subdomain, path: row.path, html });
  if (isHomePage) await putPublishedArtifact({ subdomain, path: '', html });
  return true;
}

/** Point a page's row at its copy under the site's address. False when the row is gone. */
async function pointRowAtAddress(executor: Pick<typeof db, 'update'>, site: PublishedSite, row: PublishedRow): Promise<boolean> {
  // `updatedAt` is written back as it was: this is not a new publish, and staleness is measured from it.
  const updated = await executor
    .update(publishedPages)
    .set({ artifactKey: buildPublishedKey(site.subdomain, row.path), updatedAt: row.updatedAt })
    .where(eq(publishedPages.pageId, row.pageId))
    .returning({ pageId: publishedPages.pageId });
  return updated.length > 0;
}

/** Once a page's row points at its copy: remove the old copy and update the custom hosts. */
async function finishAtAddress(site: PublishedSite, row: PublishedRow, stillPublished: boolean): Promise<void> {
  const { driveId, subdomain, homePageId } = site;
  const { pageId, path } = row;
  if (!stillPublished) {
    // The page was deleted since the row was read: take down the copy just written.
    for (const written of keysAtAddress(site, row)) await deletePublishedArtifact(written);
    return;
  }
  if (row.artifactKey !== buildPublishedKey(subdomain, path)) await deleteOldCopy(row.artifactKey, pageId, subdomain);
  await mirrorPublishedPageToHosts({ driveId, subdomain, path, pageId, homePageId });
}

/**
 * Remove the copy a page has left behind. A subdomain the drive gave up may be another drive's by now: a file that
 * another published page is stored at stays.
 */
async function deleteOldCopy(artifactKey: string, pageId: string, currentSubdomain: string): Promise<void> {
  if (!artifactKey.startsWith(`${PUBLISHED_PREFIX}${currentSubdomain}/`)) {
    const [taken] = await db
      .select({ pageId: publishedPages.pageId })
      .from(publishedPages)
      .where(and(eq(publishedPages.artifactKey, artifactKey), ne(publishedPages.pageId, pageId)))
      .limit(1);
    if (taken) return;
  }
  await deleteQuietly(artifactKey);
}

/**
 * A page's first publish in this drive failed: it was never online here, so it must not show as published here. Its
 * record goes once nothing of it can be left in the bucket; when that isn't sure the record stays, since it says where
 * to look. A page still published in the drive it came from gets that record back (`previous`), so the next publish
 * still knows what to clear there. Never throws.
 */
async function undoFirstPublish({ pageId, keys, previous }: {
  pageId: string;
  keys: string[];
  previous?: Pick<typeof publishedPages.$inferSelect, 'driveId' | 'path' | 'artifactKey' | 'publishedBy' | 'updatedAt'>;
}): Promise<void> {
  try {
    for (const key of keys) await deletePublishedArtifact(key);
    if (previous) await db.update(publishedPages).set(previous).where(eq(publishedPages.pageId, pageId));
    else await db.delete(publishedPages).where(eq(publishedPages.pageId, pageId));
  } catch (err) {
    loggers.api.error('Failed to undo a first publish that failed; the page still counts as published', {
      pageId,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

/** Where a page was published in a drive it has left. */
type LeftCopy = Pick<typeof publishedPages.$inferSelect, 'driveId' | 'path' | 'artifactKey'>;

/**
 * Remove a page's copies from the site of a drive it has left, now that it is published in another one. Its path there
 * is free from the moment its record moved, so this takes that drive's turn and leaves what another page, or the page
 * itself, has published there since. The page is live at its new place, so a failure is logged, not thrown.
 */
async function clearLeftDrive(pageId: string, left: LeftCopy): Promise<void> {
  await tryTwice('Failed to clear a page from the drive it left', { driveId: left.driveId, pageId }, () =>
    withSiteLock(left.driveId, async (signal) => {
      const since = await db
        .select({ pageId: publishedPages.pageId, driveId: publishedPages.driveId, path: publishedPages.path, artifactKey: publishedPages.artifactKey })
        .from(publishedPages)
        .where(or(
          and(eq(publishedPages.driveId, left.driveId), or(eq(publishedPages.path, left.path), eq(publishedPages.pageId, pageId))),
          eq(publishedPages.artifactKey, left.artifactKey),
        ));
      throwIfLockLost(signal, 'clearing a page from the drive it left');

      const there = since.filter((row) => row.driveId === left.driveId);
      if (!since.some((row) => row.artifactKey === left.artifactKey)) await deleteQuietly(left.artifactKey);
      await deletePageFromCustomHosts({
        driveId: left.driveId,
        pageId,
        path: left.path,
        isHomePage: false,
        keepPath: there.some((row) => row.path === left.path),
        keepRoots: there.some((row) => row.pageId === pageId),
      });
      // The page can have been that drive's home page, so its roots can still show it.
      await syncHomeRootInTurn(left.driveId, signal);
    }));
}

/** Run something whose failure must not reach the caller: a failure is logged and it is tried once more. */
async function tryTwice(message: string, context: Record<string, unknown>, run: () => Promise<void>): Promise<void> {
  for (const attempt of [1, 2]) {
    try {
      return await run();
    } catch (err) {
      loggers.api.error(message, { ...context, attempt, error: err instanceof Error ? err.message : String(err) });
    }
  }
}

/** Remove the root and the site files at a subdomain the drive has left, unless another drive has it by now. */
async function clearLeftSubdomain(driveId: string, subdomain: string): Promise<void> {
  try {
    if (await resolvePrefixOwner(subdomain)) return;
  } catch (err) {
    loggers.api.error('Failed to clear a subdomain the drive has left', {
      driveId,
      subdomain,
      error: err instanceof Error ? err.message : String(err),
    });
    return;
  }
  const files = (['404.html', 'sitemap.xml', 'robots.txt'] as const).map((file) => buildSiteFileKey(subdomain, file));
  for (const key of [buildPublishedKey(subdomain, ''), ...files]) await deleteQuietly(key);
}

async function deleteQuietly(artifactKey: string): Promise<void> {
  try {
    await deletePublishedArtifact(artifactKey);
  } catch (cleanupError) {
    loggers.api.warn('Failed to delete stale published artifact', {
      artifactKey,
      error: cleanupError instanceof Error ? cleanupError.message : String(cleanupError),
    });
  }
}

/**
 * (Re)generate the site-level files for a published drive — `robots.txt`,
 * `sitemap.xml`, and `404.html` — and write them to storage at the subdomain
 * root (`published/<sub>/<file>`).
 *
 * Call this after EVERY publish AND unpublish in the drive: the sitemap is built
 * from the live `published_pages` rows, so regenerating on unpublish is what keeps
 * it from advertising a route that no longer serves anything.
 *
 * Best-effort by contract: these files make a published drive a "real" website
 * but are secondary to the page artifacts themselves. A failure here is logged,
 * not thrown — the caller's publish/unpublish has already succeeded, and the next
 * lifecycle event will rebuild the files. No-op when publishing is unconfigured
 * or the drive has not yet been allocated a subdomain.
 */
/**
 * Change a drive's publish subdomain and migrate all published artifacts.
 *
 * Validates the new subdomain, checks global uniqueness and claims it, then copies every published page to the new
 * prefix as it was published. Until all of them are there the old files and the rows are untouched, so a failure
 * only removes the new copies and gives the old subdomain back. After that the rows move over and the old files go.
 *
 * A page with no stored file (its upload failed) has nothing to move and does not stop the others: it is served
 * again from its next publish.
 *
 * The caller is responsible for auth and tier-gating. `setBy`: who sets it, see `publishChosenNotFoundPages`.
 */
export async function changePublishSubdomain(
  driveId: string,
  candidate: string,
  setBy?: Publisher,
): Promise<{ oldSubdomain: string | null; newSubdomain: string }> {
  return withSiteLock(driveId, (signal) => changeSubdomainInTurn(driveId, candidate, signal, setBy));
}

async function changeSubdomainInTurn(
  driveId: string,
  candidate: string,
  signal: AbortSignal,
  setBy?: Publisher,
): Promise<{ oldSubdomain: string | null; newSubdomain: string }> {
  const drive = await db.query.drives.findFirst({
    where: eq(drives.id, driveId),
    columns: { id: true, publishSubdomain: true, kind: true, orgId: true, notFoundPageId: true },
  });
  if (!drive) throw new PublishError('Drive not found', 404);
  if (isHomeDrive(drive)) throw new PublishError('Cannot change subdomain of a Home drive', 403);
  await assertOrgMayPublish(drive.orgId);

  const oldSubdomain = drive.publishSubdomain;

  const normalized = normalizeSubdomain(candidate);
  const validation = validatePublishSubdomain(normalized);
  if (!validation.valid) {
    throw new PublishError(validation.reason, 400);
  }

  if (normalized === oldSubdomain) {
    return { oldSubdomain, newSubdomain: normalized };
  }

  // A site that is on hold stays where it is until the hold is lifted.
  if (await isDriveSiteHeld(driveId)) throw new PublishHeldError(oldSubdomain ?? normalized);

  const conflict = await db.query.drives.findFirst({
    where: and(eq(drives.publishSubdomain, normalized), ne(drives.id, driveId)),
    columns: { id: true },
  });
  if (conflict) {
    throw new PublishError(`Subdomain "${normalized}" is already taken`, 409);
  }

  try {
    await db.update(drives).set({ publishSubdomain: normalized }).where(eq(drives.id, driveId));
  } catch (err) {
    if (isUniqueViolation(err)) {
      throw new PublishError(`Subdomain "${normalized}" is already taken`, 409);
    }
    throw err;
  }

  const site = isPublishConfigured() ? await loadPublishedSite(driveId) : null;
  const written: string[] = [];
  const stillPublished = new Set<string>();
  try {
    await assertPrefixWritable(normalized);
    if (site) {
      for (const row of site.rows) {
        throwIfLockLost(signal, 'moving a published page');
        written.push(...keysAtAddress(site, row));
        if (await copyToAddress(site, row)) continue;
        loggers.api.warn('Published page has no stored file to move', { driveId, pageId: row.pageId });
        // A subdomain another drive used before may still hold that drive's page here.
        for (const key of keysAtAddress(site, row)) await deletePublishedArtifact(key);
      }
    }
    if (site && oldSubdomain && drive.notFoundPageId) {
      written.push(buildSiteFileKey(normalized, '404.html'));
      await carryNotFoundPage(driveId, oldSubdomain, normalized, oldSubdomain, normalized);
    }
    throwIfLockLost(signal, 'moving a published site');
    // Again, right before the switch: a hold placed since then keeps the site at its old address.
    await assertPrefixWritable(normalized);
    if (site) {
      await db.transaction(async (tx) => {
        for (const row of site.rows) if (await pointRowAtAddress(tx, site, row)) stillPublished.add(row.pageId);
      });
    }
  } catch (err) {
    // Nothing has left the old address yet. Clear the new one while the drive still holds it, then give the old
    // subdomain back.
    loggers.api.error('Failed to move a published site to a new subdomain', {
      driveId,
      error: err instanceof Error ? err.message : String(err),
    });
    for (const key of written) await deleteQuietly(key);
    try {
      await db.update(drives).set({ publishSubdomain: oldSubdomain }).where(eq(drives.id, driveId));
    } catch (rollbackErr) {
      loggers.api.error('Failed to roll back publish subdomain after migration error', {
        driveId,
        oldSubdomain,
        attemptedSubdomain: normalized,
        error: rollbackErr instanceof Error ? rollbackErr.message : String(rollbackErr),
      });
    }
    if (err instanceof PublishHiddenError) {
      if (oldSubdomain) await pauseSite(driveId, oldSubdomain);
      throw err;
    }
    if (err instanceof PublishError) throw err;
    throw new PublishError('Failed to migrate published artifacts to new subdomain', 500);
  }

  // The site is at the new address. What follows is cleanup: a step that fails is logged.
  if (site) {
    for (const row of site.rows) {
      try {
        await finishAtAddress(site, row, stillPublished.has(row.pageId));
      } catch (err) {
        loggers.api.error('Failed to finish moving a published page', {
          driveId,
          pageId: row.pageId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }
  if (site && oldSubdomain) {
    await updateDomainNotFoundPages(driveId, oldSubdomain, normalized);
    await clearLeftSubdomain(driveId, oldSubdomain);
  }
  // Regenerate robots/sitemap/404 under the new prefix.
  await regenerateSiteFilesInTurn(driveId);
  if (!oldSubdomain && setBy) await publishChosenNotFoundPages(driveId, setBy, regenerateSiteFilesInTurn);

  // The old prefix is not cleared as a whole: once the DB pointer changes, the old
  // subdomain can be claimed by another drive, and prefix-wide deletion could remove
  // artifacts that no longer belong to this drive.
  return { oldSubdomain, newSubdomain: normalized };
}

/**
 * A hold placed during a change that was called off paused the address the drive had at that moment, so pause the one
 * it is back at. On a failure the visibility sweep does it.
 */
async function pauseSite(driveId: string, subdomain: string): Promise<void> {
  try {
    await movePrefix(createPublishedObjectStoreOrEmpty(), `${PUBLISHED_PREFIX}${subdomain}/`, `${PARKED_PREFIX}${subdomain}/`);
  } catch (err) {
    loggers.api.error('Failed to pause a site after a subdomain change was called off', {
      driveId,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

/** Write a published custom 404 page under another prefix (or the same one), its links to the site updated. */
async function carryNotFoundPage(driveId: string, fromPrefix: string, toPrefix: string, from: string, to: string): Promise<void> {
  const stored = await readPublishedArtifact(buildSiteFileKey(fromPrefix, '404.html'));
  if (stored === null) {
    // A subdomain another drive used before may still hold that drive's file.
    if (fromPrefix !== toPrefix) await deletePublishedArtifact(buildSiteFileKey(toPrefix, '404.html'));
    return;
  }
  const body = readdressArtifact(stored, { from: `https://${from}.${PUBLISH_HOST}`, to: `https://${to}.${PUBLISH_HOST}` });
  await putPublishedSiteFile({ prefix: toPrefix, file: '404.html', body });
  if (fromPrefix !== toPrefix) await recordNotFoundCopy(driveId, fromPrefix, toPrefix);
}

/** Point the links of the domains' own 404 pages at the new subdomain. Best-effort, once the site has moved. */
async function updateDomainNotFoundPages(driveId: string, from: string, to: string): Promise<void> {
  try {
    const domains = await db
      .select({ hostname: customDomains.hostname })
      .from(customDomains)
      .where(and(eq(customDomains.driveId, driveId), isNotNull(customDomains.publishNotFoundPageId)));
    for (const { hostname } of domains) await carryNotFoundPage(driveId, hostname, hostname, from, to);
  } catch (err) {
    loggers.api.warn('Failed to update the links of a domain 404 page', {
      driveId,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

/** Someone publishing a page: it is rendered as it is now, and its files are checked as this person. */
export interface PagePublication {
  pageId: string;
  actor: AccessActor;
}

/**
 * Setting a drive's first address publishes the 404 pages chosen before, by the drive or one of its domains: there was
 * no site to put them on. Only those the person setting it may publish, with their file access. Never throws.
 */
async function publishChosenNotFoundPages(driveId: string, setBy: Publisher, regenerate: typeof regenerateSiteFilesInTurn): Promise<void> {
  try {
    for (const page of await chosenNotFoundPages({ driveId })) {
      if (await mayPublishPage(page, setBy)) await regenerate(driveId, { pageId: page.pageId, actor: setBy.actor });
    }
  } catch (error) {
    loggers.api.error('Could not publish the 404 page chosen before the first address', error as Error, { driveId });
  }
}

/** Whether a page chosen as a 404 page can still serve as one. */
async function isNotFoundPageAvailable(driveId: string, pageId: string): Promise<boolean> {
  const page = await db.query.pages.findFirst({
    where: and(
      eq(pages.id, pageId),
      eq(pages.driveId, driveId),
      eq(pages.isTrashed, false),
      inArray(pages.type, getPublishablePageTypes()),
    ),
    columns: { id: true },
  });
  return Boolean(page);
}

/**
 * What a prefix (subdomain or custom host) should serve as its custom 404 page: a new rendering when `publication`
 * publishes that page, and otherwise the stored one, if it was made from that page. An edit to the page is not on the
 * web until someone publishes it, and the page is only ever rendered with the file access of someone who publishes
 * that very page: chooses it, publishes it, sets the site's first address, makes the domain that chose it active, or
 * brings it back from the trash. Until then the generic page is served.
 */
async function resolveNotFoundPage(
  prefix: string,
  params: Omit<Parameters<typeof renderNotFoundPageHtml>[0], 'actor'>,
  publication: PagePublication | undefined,
): Promise<{ kind: 'render'; html: string } | { kind: 'keep' } | { kind: 'unavailable' }> {
  if (publication?.pageId === params.pageId) {
    const html = await renderNotFoundPageHtml({ ...params, actor: publication.actor });
    return html ? { kind: 'render', html } : { kind: 'unavailable' };
  }
  if (!(await publishedArtifactExists(buildSiteFileKey(prefix, '404.html')))) return { kind: 'unavailable' };
  // A file without a record is taken to be the chosen page's.
  const source = await notFoundFileSource(params.driveId, prefix);
  const isStored = source === undefined || source === params.pageId;
  return { kind: isStored && (await isNotFoundPageAvailable(params.driveId, params.pageId)) ? 'keep' : 'unavailable' };
}

/**
 * Render a drive's custom 404 page (an author-chosen CANVAS page) through the
 * same asset/inter-page-link rewriting `publishCanvasPage` uses for a normal
 * publish — simplified: no `published_pages` row, no per-page SEO override
 * merge, always `robots: noindex` (a 404 document is never a real, indexable
 * route). The drive's default share image and favicon are still applied
 * (same precedence as a normal publish: the page's own tag wins) so a shared
 * 404 page looks consistent with the rest of the site if its link is ever
 * pasted somewhere.
 *
 * Embedded files are checked as `actor`, the person publishing the page.
 *
 * Returns null when the page is missing, trashed, not CANVAS, out of this
 * drive, or rendering throws — callers must fall back to `buildNotFoundHtml`.
 */
async function renderNotFoundPageHtml(params: {
  driveId: string;
  pageId: string;
  subdomain: string;
  homePageId: string | null;
  publishFaviconUrl: string | null;
  publishDefaultOgImageUrl: string | null;
  actor: AccessActor;
}): Promise<string | null> {
  const { driveId, pageId, subdomain, homePageId, publishFaviconUrl, publishDefaultOgImageUrl, actor } = params;
  try {
    const page = await db.query.pages.findFirst({
      where: and(
        eq(pages.id, pageId),
        eq(pages.driveId, driveId),
        eq(pages.isTrashed, false),
        inArray(pages.type, getPublishablePageTypes()),
      ),
      columns: { type: true, title: true, content: true, contentMode: true, siteMode: true },
    });
    if (!page) return null;

    const prepared = await preparePublishContent({
      type: page.type as PageType,
      content: page.content,
      contentMode: page.contentMode,
      driveId,
      subdomain,
      homePageId,
      currentPageId: pageId,
      currentPath: '',
      actor,
      siteMode: page.siteMode,
    });
    const { meta } = prepared;
    const favicon = resolveFaviconTags(meta.faviconHref, publishFaviconUrl, FAVICON_BASE_URL);
    const formActionOrigin = process.env.WEB_APP_URL || process.env.NEXT_PUBLIC_APP_URL;

    // A canvas page assigned as the 404 page keeps its own published
    // theme-bridge preference here too — otherwise unknown URLs would force
    // the theme override even though the author explicitly turned it off
    // for this page's normal published artifact.
    const publishedRow = await db.query.publishedPages.findFirst({
      where: eq(publishedPages.pageId, pageId),
      columns: { themeBridgeEnabled: true },
    });

    return prepared.render({
      // Same precedence as a normal publish (resolvePublishedMeta): the
      // page's own code-authored meta wins over its internal page title.
      title: meta.ogTitle || meta.title || page.title || 'Page not found',
      assetBaseUrl: getPublishAssetBaseUrl(),
      faviconHref: favicon.faviconHref,
      faviconBaseUrl: favicon.faviconBaseUrl,
      ogImageUrl: meta.ogImageUrl ?? publishDefaultOgImageUrl ?? undefined,
      description: meta.ogDescription || meta.description,
      robots: 'noindex',
      formActionOrigin,
      injectThemeBridge: publishedRow?.themeBridgeEnabled ?? true,
    });
  } catch (err) {
    loggers.api.warn('Failed to render custom 404 page; falling back to generic 404', {
      driveId,
      pageId,
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

/**
 * Bring a custom domain's own `publishNotFoundPageId` override to that host's
 * `404.html`, bypassing the drive-wide copy: written when `publication`
 * publishes it, kept as published otherwise (`resolveNotFoundPage`).
 *
 * Returns `true` when the host serves the override, `false`
 * when it can't (page trashed/missing/non-canvas — e.g. trashed AFTER the
 * override was set; soft-delete never clears the FK, only a hard delete does
 * via `onDelete: 'set null'`). Callers MUST fall back to mirroring the
 * drive-wide 404.html for this host when this returns `false` — leaving the
 * host on a stale or absent 404.html is exactly the bug this return value
 * exists to prevent. See `mirror404ToHosts` / `mirrorDriveToCustomHost`.
 */
export async function renderDomainNotFoundOverride(params: {
  driveId: string;
  host: string;
  pageId: string;
  subdomain: string;
  homePageId: string | null;
  publishFaviconUrl: string | null;
  publishDefaultOgImageUrl: string | null;
}, publication?: PagePublication): Promise<boolean> {
  const { host, ...renderParams } = params;
  const notFound = await resolveNotFoundPage(host, renderParams, publication);
  if (notFound.kind === 'unavailable') {
    loggers.api.warn('Custom domain 404 override page unavailable (missing/trashed/not published) — falling back to the drive-wide 404', {
      driveId: params.driveId,
      host,
      pageId: params.pageId,
    });
    return false;
  }
  if (notFound.kind === 'render') {
    await putPublishedSiteFile({ prefix: host, file: '404.html', body: notFound.html });
    await recordNotFoundFile(params.driveId, host, params.pageId);
  }
  return true;
}

/**
 * `renderDomainNotFoundOverride` for a domain that someone makes active: that publishes the 404 page the domain chose
 * before, unless it is there already. Only if they may publish it, with their file access.
 */
export function renderDomainNotFoundBy(publisher: Publisher): RenderDomainNotFoundOverride {
  return async (params) =>
    (await renderDomainNotFoundOverride(params)) ||
    ((await mayPublishPage(params, publisher)) && renderDomainNotFoundOverride(params, { pageId: params.pageId, actor: publisher.actor }));
}

/**
 * `regenerateSiteFilesInTurn`, for a caller that does not hold the drive's site lock. In turn with a move to the trash,
 * so a 404 page being rendered from a page is not written back once that page is in the trash. Never throws.
 */
export async function regeneratePublishedSiteFiles(driveId: string, publication?: PagePublication): Promise<void> {
  if (!isPublishConfigured()) return;
  try {
    await withSiteLock(driveId, () => regenerateSiteFilesInTurn(driveId, publication));
  } catch (err) {
    loggers.api.warn('Failed to regenerate published site files', {
      driveId,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

/**
 * The files themselves. The caller holds the drive's site lock. Never throws.
 * `publication`: the page being published now, if that is why the files are regenerated.
 */
export async function regenerateSiteFilesInTurn(driveId: string, publication?: PagePublication): Promise<void> {
  try {
    if (!isPublishConfigured()) return;

    const drive = await db.query.drives.findFirst({
      where: eq(drives.id, driveId),
      columns: {
        name: true,
        publishSubdomain: true,
        homePageId: true,
        notFoundPageId: true,
        publishFaviconUrl: true,
        publishDefaultOgImageUrl: true,
      },
    });
    const subdomain = drive?.publishSubdomain;
    if (!subdomain) return;

    // Resolve primary host: custom domain (if active) or subdomain fallback.
    // Loading domains here means sitemap/robots URLs point at the customer's
    // domain on every copy — subdomain and custom-host alike.
    const activeDomains = await getActiveDomainRecords(driveId);
    const primaryHost = resolvePrimaryPublishedHost({ subdomain, publishHost: PUBLISH_HOST, activeDomains });
    const origin = `https://${primaryHost}`;

    // eslint-disable-next-line no-restricted-syntax -- pre-existing unbounded findMany, not fixed by Phase 8 (PageSpace epic j44e35jwzlhr54fbmruk3k4i follow-up)
    const allPublished = await db.query.publishedPages.findMany({
      where: eq(publishedPages.driveId, driveId),
      columns: { pageId: true, path: true, updatedAt: true, noindex: true },
    });
    // Pages flagged noindex emit robots=noindex and must not be advertised in the
    // sitemap either, so crawlers never discover them through it.
    const published = allPublished.filter((row) => !row.noindex);

    // The home page is canonicalised to the subdomain root (where it is
    // mirror-served) instead of its slug, so the inventory has no duplicate for
    // it — but ONLY when the root mirror actually exists. `syncPublishedHomeRoot`
    // writes `published/<sub>/index.html` whenever a published page is made the
    // home, but a page published at its slug and made home BEFORE the first sync
    // may still not have the mirror. Confirm the root object exists before
    // advertising `/` to avoid surfacing a dead route.
    const homeRow = drive.homePageId
      ? published.find((row) => row.pageId === drive.homePageId)
      : undefined;
    let rootMirrorExists = false;
    if (homeRow) {
      try {
        rootMirrorExists = await publishedArtifactExists(buildPublishedKey(subdomain, ''));
      } catch (err) {
        // If we can't determine whether the mirror exists, fall back to the
        // slug URL (which always serves) rather than risk advertising a dead
        // root — and don't let a probe failure abort the whole regeneration.
        loggers.api.warn('Failed to probe published home-page root mirror; using slug URL in sitemap', {
          driveId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    // Build one sitemap entry per published page (noindex pages already filtered
    // out of `published` above, so the sitemap never advertises them).
    const routes = published.map((row) => ({
      loc:
        rootMirrorExists && row.pageId === drive.homePageId
          ? `${origin}/`
          : `${origin}/${row.path}`,
      lastmod: row.updatedAt?.toISOString(),
    }));

    const sitemapXml = buildSitemapXml(routes);
    const robotsTxt = buildRobotsTxt({ sitemapUrl: `${origin}/sitemap.xml` });
    const notFound = drive.notFoundPageId
      ? await resolveNotFoundPage(subdomain, {
          driveId,
          pageId: drive.notFoundPageId,
          subdomain,
          homePageId: drive.homePageId,
          publishFaviconUrl: drive.publishFaviconUrl,
          publishDefaultOgImageUrl: drive.publishDefaultOgImageUrl,
        }, publication)
      : null;
    const notFoundHtml = notFound?.kind === 'render' ? notFound.html : buildNotFoundHtml({ siteName: drive.name ?? undefined });

    await Promise.all([
      putPublishedSiteFile({ prefix: subdomain, file: 'robots.txt', body: robotsTxt }),
      putPublishedSiteFile({ prefix: subdomain, file: 'sitemap.xml', body: sitemapXml }),
      ...(notFound?.kind === 'keep' ? [] : [
        putPublishedSiteFile({ prefix: subdomain, file: '404.html', body: notFoundHtml })
          .then(() => recordNotFoundFile(driveId, subdomain, notFound?.kind === 'render' ? drive.notFoundPageId : null)),
      ]),
    ]);

    // Mirror the 404.html to every active custom-domain host so unknown paths
    // render the branded not-found page there too. Hosts with their own
    // `publishNotFoundPageId` override get their own rendered 404 instead of
    // the drive-wide copy. Best-effort (errors logged internally).
    await mirror404ToHosts(
      driveId,
      subdomain,
      {
        homePageId: drive.homePageId,
        publishFaviconUrl: drive.publishFaviconUrl,
        publishDefaultOgImageUrl: drive.publishDefaultOgImageUrl,
      },
      (params) => renderDomainNotFoundOverride(params, publication),
    );
  } catch (err) {
    loggers.api.warn('Failed to regenerate published site files', {
      driveId,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

/**
 * Deliberately (re)publish a drive's canvas home page. Because the page is the
 * drive's home page, `publishCanvasPage` mirrors it to the subdomain root so
 * `<subdomain>.pagespace.site/` serves it (in addition to its slug path), and
 * allocates the drive's publish subdomain if it doesn't have one yet.
 *
 * This is a deliberate publish action — setting a page as the home page never
 * calls it. Returns null only when the drive has no home page set (the caller
 * maps that to a 400); all other failure modes surface as `PublishError`
 * (non-canvas → 400, Home drive → 403, …).
 */
export async function publishHomePageAtRoot(
  driveId: string,
  actor: AccessActor,
  canEdit?: Publisher['canEdit'],
): Promise<PublishCanvasPageResult | null> {
  const drive = await db.query.drives.findFirst({
    where: eq(drives.id, driveId),
    columns: { id: true, homePageId: true },
  });

  if (!drive?.homePageId) return null;

  return publishCanvasPage({
    pageId: drive.homePageId,
    driveId,
    actor,
    canEdit,
  });
}

/**
 * Make the site's roots show the drive's current home page: the subdomain's, and that of every custom domain without a
 * landing page of its own.
 *
 * Called (fire-and-forget) after `homePageId` changes on a drive: from the PATCH /api/drives/[driveId] route, the
 * `set_home_page` AI tool and moves that take the home page away. Never blocks the metadata update; a failure is
 * logged and tried once more, then left.
 *
 *   - home page published in this drive   → its published file is copied to the roots
 *   - not published there, or no home page → the roots are removed
 *
 * The copy is the published file byte for byte: nothing is rendered, so nothing goes live that wasn't published.
 * Repeating it changes nothing.
 */
export async function syncPublishedHomeRoot(driveId: string): Promise<void> {
  if (!isPublishConfigured()) return;
  await tryTwice('Failed to sync the published home page', { driveId }, () =>
    withSiteLock(driveId, (signal) => syncHomeRootInTurn(driveId, signal)));
}

/** Tries every root, then throws the first failure. */
async function syncHomeRootInTurn(driveId: string, signal: AbortSignal): Promise<void> {
  const drive = await db.query.drives.findFirst({
    where: eq(drives.id, driveId),
    columns: { publishSubdomain: true, homePageId: true },
  });
  if (!drive) return;

  // In this drive: a home page that moved in can still be published in the one it came from.
  const published = drive.homePageId
    ? await db.query.publishedPages.findFirst({
        where: and(eq(publishedPages.pageId, drive.homePageId), eq(publishedPages.driveId, driveId)),
        columns: { artifactKey: true },
      })
    : undefined;
  const source = published?.artifactKey ?? null;
  throwIfLockLost(signal, 'updating the roots of a published site');

  const ownRoot = async () => {
    if (!drive.publishSubdomain) return;
    const root = buildPublishedKey(drive.publishSubdomain, '');
    await (source ? copyPublishedArtifact(source, root) : deletePublishedArtifact(root));
  };
  const results = await Promise.allSettled([ownRoot(), setHomeRootOnCustomHosts(driveId, source)]);
  // The sitemap lists `/` only while the subdomain's root exists.
  await regenerateSiteFilesInTurn(driveId);
  const failure = results.find((result) => result.status === 'rejected');
  if (failure) throw failure.reason;
}

/**
 * Remove the subdomain-root mirror for a drive (the served copy of the home page
 * at `<subdomain>.pagespace.site/`). Called when the home page is unpublished so
 * the root stops serving it. This only *un-serves* the root copy — it never
 * publishes anything. No-op when the drive has no subdomain or publishing is not
 * configured.
 *
 * Throws if the delete itself fails: the caller (unpublish) must NOT report
 * success while the home page is still publicly reachable at the root. Callers
 * run this before committing the rest of the unpublish so a failure is retryable.
 */
export async function clearPublishedHomeRoot(driveId: string): Promise<void> {
  if (!isPublishConfigured()) return;

  const drive = await db.query.drives.findFirst({
    where: eq(drives.id, driveId),
    columns: { publishSubdomain: true },
  });
  if (!drive?.publishSubdomain) return;

  try {
    await deletePublishedArtifact(buildPublishedKey(drive.publishSubdomain, ''));
  } catch (err) {
    loggers.api.warn('Failed to clear published home-page root mirror', {
      driveId,
      error: err instanceof Error ? err.message : String(err),
    });
    throw err;
  }
}
