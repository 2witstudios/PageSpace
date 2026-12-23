import { NextResponse } from 'next/server';
import { z } from 'zod';
import { authenticateRequestWithOptions, isAuthError } from '@/lib/auth';
import { actorFromAuth, deniedResponse } from '@/lib/auth/request-actor';
import { db } from '@pagespace/db/db'
import { eq, and, desc, asc } from '@pagespace/db/operators'
import { favorites } from '@pagespace/db/schema/core';
import { getBatchPagePermissions, getDriveIdsForUser, getUserDriveAccess } from '@pagespace/lib/permissions/permissions';
import { loggers } from '@pagespace/lib/logging/logger-config';
import { auditRequest } from '@pagespace/lib/audit/audit-log';

const AUTH_OPTIONS = { allow: ['session'] as const, requireCSRF: true };
const AUTH_OPTIONS_READ = { allow: ['session'] as const };

const addFavoriteSchema = z.object({
  itemType: z.enum(['page', 'drive']),
  itemId: z.string().min(1).max(255),
});

export type FavoriteItem = {
  id: string;
  itemType: 'page' | 'drive';
  position: number;
  createdAt: string;
  page?: {
    id: string;
    title: string;
    type: string;
    driveId: string;
    driveName: string;
  };
  drive?: {
    id: string;
    name: string;
  };
};

export async function GET(req: Request) {
  const auth = await authenticateRequestWithOptions(req, AUTH_OPTIONS_READ);
  if (isAuthError(auth)) return auth.error;
  const userId = auth.userId;

  auditRequest(req, { eventType: 'data.read', userId, resourceType: 'favorites', resourceId: 'self' });

  try {
    // eslint-disable-next-line no-restricted-syntax -- pre-existing unbounded findMany, not fixed by Phase 8 (PageSpace epic j44e35jwzlhr54fbmruk3k4i follow-up)
    const userFavorites = await db.query.favorites.findMany({
      where: eq(favorites.userId, userId),
      orderBy: [asc(favorites.position), desc(favorites.createdAt)],
      with: {
        page: {
          columns: {
            id: true,
            title: true,
            type: true,
            driveId: true,
          },
          with: {
            drive: {
              columns: {
                id: true,
                name: true,
              },
            },
          },
        },
        drive: {
          columns: {
            id: true,
            name: true,
          },
        },
      },
    });

    const actor = actorFromAuth(auth);
    const [pagePermissions, driveIds] = await Promise.all([
      getBatchPagePermissions(actor, userFavorites.flatMap(fav => (fav.page ? [fav.page.id] : []))),
      getDriveIdsForUser(actor, { includeUnlisted: true }),
    ]);
    const openDrives = new Set(driveIds);

    const items: FavoriteItem[] = userFavorites
      .filter(fav => fav.itemType === 'page'
        ? fav.page && pagePermissions.get(fav.page.id)?.canView
        : fav.drive && openDrives.has(fav.drive.id))
      .map(fav => ({
        id: fav.id,
        itemType: fav.itemType,
        position: fav.position,
        createdAt: fav.createdAt.toISOString(),
        ...(fav.itemType === 'page' && fav.page
          ? {
              page: {
                id: fav.page.id,
                title: fav.page.title,
                type: fav.page.type,
                driveId: fav.page.driveId,
                driveName: fav.page.drive?.name ?? '',
              },
            }
          : {}),
        ...(fav.itemType === 'drive' && fav.drive
          ? {
              drive: {
                id: fav.drive.id,
                name: fav.drive.name,
              },
            }
          : {}),
      }));

    auditRequest(req, { eventType: 'data.read', userId: auth.userId, resourceType: 'favorite', resourceId: 'self' });

    return NextResponse.json({ favorites: items });
  } catch (error) {
    loggers.api.error('Error fetching favorites:', error as Error);
    return NextResponse.json({ error: 'Failed to fetch favorites' }, { status: 500 });
  }
}

export async function POST(req: Request) {
  const auth = await authenticateRequestWithOptions(req, AUTH_OPTIONS);
  if (isAuthError(auth)) return auth.error;
  const userId = auth.userId;

  auditRequest(req, { eventType: 'data.write', userId, resourceType: 'favorites', resourceId: 'self' });

  try {
    const parsed = addFavoriteSchema.safeParse(await req.json());
    if (!parsed.success) {
      return NextResponse.json({ error: 'itemType must be "page" or "drive", and itemId is required' }, { status: 400 });
    }
    const { itemType, itemId } = parsed.data;

    // One answer for no access and for no such item. Someone who has access but must first sign
    // in again for the organization is told that instead.
    const actor = actorFromAuth(auth);
    const canOpen = itemType === 'page'
      ? (await getBatchPagePermissions(actor, [itemId])).get(itemId)?.canView
      : await getUserDriveAccess(actor, itemId);
    if (!canOpen) {
      return deniedResponse(actor, itemId, NextResponse.json({ error: itemType === 'page' ? 'Page not found' : 'Drive not found' }, { status: 404 }));
    }

    // Check if already favorited
    const existing = await db.query.favorites.findFirst({
      where: and(
        eq(favorites.userId, userId),
        itemType === 'page' ? eq(favorites.pageId, itemId) : eq(favorites.driveId, itemId)
      ),
    });

    if (existing) {
      return NextResponse.json({ error: 'Already favorited' }, { status: 409 });
    }

    // Get max position for ordering
    const maxPositionResult = await db.query.favorites.findFirst({
      where: eq(favorites.userId, userId),
      orderBy: desc(favorites.position),
      columns: { position: true },
    });
    const nextPosition = (maxPositionResult?.position ?? -1) + 1;

    const [newFavorite] = await db
      .insert(favorites)
      .values({
        userId,
        itemType,
        pageId: itemType === 'page' ? itemId : null,
        driveId: itemType === 'drive' ? itemId : null,
        position: nextPosition,
      })
      .returning();

    return NextResponse.json({ favorite: newFavorite }, { status: 201 });
  } catch (error) {
    loggers.api.error('Error adding favorite:', error as Error);
    return NextResponse.json({ error: 'Failed to add favorite' }, { status: 500 });
  }
}
