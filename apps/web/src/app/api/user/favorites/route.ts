import { NextResponse } from 'next/server';
import { z } from 'zod';
import { authenticateRequestWithOptions, isAuthError } from '@/lib/auth';
import { actorFromAuth, deniedResponse } from '@/lib/auth/request-actor';
import { db } from '@pagespace/db/db'
import { eq, and, desc, asc, inArray } from '@pagespace/db/operators'
import { users } from '@pagespace/db/schema/auth';
import { favorites } from '@pagespace/db/schema/core';
import { userProfiles } from '@pagespace/db/schema/members';
import { decryptUsersByIdOnce } from '@pagespace/lib/auth/user-repository';
import { getBatchPagePermissions, getDriveIdsForUser, getUserDriveAccess } from '@pagespace/lib/permissions/permissions';
import { dmMessageRepository } from '@pagespace/lib/services/dm-message-repository';
import { loggers } from '@pagespace/lib/logging/logger-config';
import { auditRequest } from '@pagespace/lib/audit/audit-log';

const AUTH_OPTIONS = { allow: ['session'] as const, requireCSRF: true };
const AUTH_OPTIONS_READ = { allow: ['session'] as const };

const addFavoriteSchema = z.object({
  itemType: z.enum(['page', 'drive', 'dm']),
  itemId: z.string().min(1).max(255),
});

export type FavoriteItem = {
  id: string;
  itemType: 'page' | 'drive' | 'dm';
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
  /** A direct message conversation, and the other person in it as the DM lists show them. */
  dm?: {
    id: string;
    userId: string;
    name: string;
    avatarUrl: string | null;
    /** users.accountType: marks a self-named AI agent account beside the name. */
    accountType: string | null;
  };
};

/** How the DM lists name and picture each of these people. */
async function dmPeople(userIds: string[]) {
  if (userIds.length === 0) return new Map<string, { name: string; avatarUrl: string | null; accountType: string | null }>();
  const rows = await db
    .select({
      id: users.id,
      name: users.name,
      image: users.image,
      accountType: users.accountType,
      username: userProfiles.username,
      displayName: userProfiles.displayName,
      profileAvatarUrl: userProfiles.avatarUrl,
    })
    .from(users)
    .leftJoin(userProfiles, eq(userProfiles.userId, users.id))
    .where(inArray(users.id, userIds));
  const people = await decryptUsersByIdOnce(rows);
  return new Map([...people].map(([id, person]) => [id, {
    name: person.displayName || person.name || person.username || '',
    avatarUrl: person.image || person.profileAvatarUrl,
    accountType: person.accountType,
  }]));
}

const NOT_FOUND = { page: 'Page not found', drive: 'Drive not found', dm: 'Conversation not found' } as const;
const ITEM_COLUMN = { page: favorites.pageId, drive: favorites.driveId, dm: favorites.dmConversationId } as const;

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
        dmConversation: {
          columns: {
            id: true,
            participant1Id: true,
            participant2Id: true,
          },
        },
      },
    });

    const actor = actorFromAuth(auth);
    /** The other person in each favorited DM the viewer is in, by conversation. */
    const otherUserIds = new Map(userFavorites.flatMap(({ dmConversation: dm }) => {
      if (dm?.participant1Id === userId) return [[dm.id, dm.participant2Id] as const];
      if (dm?.participant2Id === userId) return [[dm.id, dm.participant1Id] as const];
      return [];
    }));
    const [pagePermissions, driveIds, people] = await Promise.all([
      getBatchPagePermissions(actor, userFavorites.flatMap(fav => (fav.page ? [fav.page.id] : []))),
      getDriveIdsForUser(actor, { includeUnlisted: true }),
      dmPeople([...new Set(otherUserIds.values())]),
    ]);
    const dmOf = (conversationId: string | undefined): FavoriteItem['dm'] => {
      const otherUserId = conversationId === undefined ? undefined : otherUserIds.get(conversationId);
      const person = otherUserId === undefined ? undefined : people.get(otherUserId);
      return conversationId && otherUserId && person ? { id: conversationId, userId: otherUserId, ...person } : undefined;
    };
    const openDrives = new Set(driveIds);

    const items: FavoriteItem[] = userFavorites
      .filter(fav => {
        if (fav.itemType === 'page') return fav.page && pagePermissions.get(fav.page.id)?.canView;
        if (fav.itemType === 'drive') return fav.drive && openDrives.has(fav.drive.id);
        return dmOf(fav.dmConversation?.id);
      })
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
        ...(fav.itemType === 'dm' ? { dm: dmOf(fav.dmConversation?.id) } : {}),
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
      return NextResponse.json({ error: 'itemType must be "page", "drive" or "dm", and itemId is required' }, { status: 400 });
    }
    const { itemType, itemId } = parsed.data;

    // One answer for no access and for no such item. Someone who has access but must first sign
    // in again for the organization is told that instead.
    const actor = actorFromAuth(auth);
    const notFound = NextResponse.json({ error: NOT_FOUND[itemType] }, { status: 404 });
    if (itemType === 'dm') {
      if (!(await dmMessageRepository.findConversationForParticipant(itemId, userId))) return notFound;
    } else {
      const canOpen = itemType === 'page'
        ? (await getBatchPagePermissions(actor, [itemId])).get(itemId)?.canView
        : await getUserDriveAccess(actor, itemId);
      if (!canOpen) return deniedResponse(actor, itemId, notFound);
    }

    // Check if already favorited
    const existing = await db.query.favorites.findFirst({
      where: and(
        eq(favorites.userId, userId),
        eq(ITEM_COLUMN[itemType], itemId)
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
        dmConversationId: itemType === 'dm' ? itemId : null,
        position: nextPosition,
      })
      .returning();

    return NextResponse.json({ favorite: newFavorite }, { status: 201 });
  } catch (error) {
    loggers.api.error('Error adding favorite:', error as Error);
    return NextResponse.json({ error: 'Failed to add favorite' }, { status: 500 });
  }
}
