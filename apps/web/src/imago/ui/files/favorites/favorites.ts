'use client';

import useSWR from 'swr';
import { withAccountType } from '../../messages/message-model/account-type';
import { isPageTypeValue, type PageTypeValue } from '@pagespace/lib/utils/enums';

/** apps/web's favorites: pages, drives and DMs across every drive, in the user's order. */
export const FAVORITES = '/api/user/favorites';

export type FavoritePage = {
  readonly id: string;
  /** The drive the page lives in. */
  readonly driveId: string;
  readonly title: string;
  readonly type: PageTypeValue;
};

/** A favorited DM and the other person in it. A DM is in no drive. */
export type FavoriteDm = {
  readonly id: string;
  readonly userId: string;
  readonly name: string;
  readonly avatarUrl: string | null;
  readonly accountType?: string;
};

export type Favorite = ({ readonly kind: 'page' } & FavoritePage) | ({ readonly kind: 'dm' } & FavoriteDm);

type Fields = Readonly<Record<string, unknown>>;

const fieldsOf = (value: unknown): Fields | null => (typeof value === 'object' && value !== null ? (value as Fields) : null);

const pageOf = ({ page }: Fields, driveId: string | null): readonly Favorite[] => {
  const { id, title, type, driveId: owner } = fieldsOf(page) ?? {};
  return typeof id === 'string' && typeof title === 'string' && typeof type === 'string' && isPageTypeValue(type) &&
    typeof owner === 'string' && (driveId === null || owner === driveId)
    ? [{ kind: 'page', id, driveId: owner, title, type }]
    : [];
};

const dmOf = ({ dm }: Fields): readonly Favorite[] => {
  const { id, userId, name, avatarUrl, accountType } = fieldsOf(dm) ?? {};
  if (typeof id !== 'string' || typeof userId !== 'string') return [];
  return [{
    kind: 'dm',
    id,
    userId,
    // As the Messages list names someone whose name is missing.
    name: typeof name === 'string' && name !== '' ? name : 'Unknown user',
    avatarUrl: typeof avatarUrl === 'string' ? avatarUrl : null,
    ...withAccountType('accountType', typeof accountType === 'string' ? accountType : null),
  }];
};

/** A drive's favorite pages and every favorited DM from GET /api/user/favorites, in the user's order; every drive's pages with a null drive. */
export const favoritesOf = (body: unknown, driveId: string | null): readonly Favorite[] => {
  const favorites = fieldsOf(body)?.favorites;
  if (!Array.isArray(favorites)) return [];
  return favorites.flatMap((item: unknown) => {
    const fields = fieldsOf(item);
    if (fields?.itemType === 'page') return pageOf(fields, driveId);
    return fields?.itemType === 'dm' ? dmOf(fields) : [];
  });
};

/** A drive's favorite pages and every favorited DM, live with the API; every drive's pages with a null drive. */
export const useFavorites = (driveId: string | null): readonly Favorite[] => {
  const { data } = useSWR<unknown>(FAVORITES);
  return favoritesOf(data, driveId);
};
