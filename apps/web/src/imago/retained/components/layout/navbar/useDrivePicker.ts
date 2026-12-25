"use client";

import { useCallback, useMemo } from "react";
import { useRouter } from "@/imago/routing/navigation";

import { groupPickerDrives, type PickerGroup } from "@pagespace/lib/organizations/drive-picker-groups";
import { useDriveStore, type Drive } from "@/hooks/useDrive";
import { useMyOrganizations } from "@/hooks/useMyOrganizations";
import { useFavorites } from "@/imago/retained/hooks/useFavorites";
import { fetchWithAuth } from "@/lib/auth/auth-fetch";
import { switchScopeHref } from "@/imago/ui/frame/drives/drives";
import { useHomeDriveId } from "@/imago/ui/frame/drives/home-drive-context";
import { useRouteAddress } from "@/imago/ui/frame/drives/use-section-scope";
import { stageFor } from "@/imago/ui/frame/stage/stage";
import { dispatch, transactions } from "@/imago/ui/store/transactions";

const RECENT_LIMIT = 5;

/**
 * Everything a drive picker needs that is not presentation: the three drive
 * lists, and what selecting or starring a drive does.
 *
 * Lifted out of the sidebar's DriveSwitcher so the header's crumb and the
 * sidebar open ONE picker with one definition of "recent" and one way of
 * switching drive. Recent ordering rests on `lastAccessedAt`, which is bumped
 * optimistically on select and persisted fire-and-forget; the server never
 * gates the navigation.
 */
export function useDrivePicker(query: string) {
  const router = useRouter();
  const address = useRouteAddress();
  const homeDriveId = useHomeDriveId();

  const drives = useDriveStore((state) => state.drives);
  const setCurrentDrive = useDriveStore((state) => state.setCurrentDrive);
  const updateDrive = useDriveStore((state) => state.updateDrive);

  const driveIds = useFavorites((state) => state.driveIds);
  const addFavorite = useFavorites((state) => state.addFavorite);
  const removeFavorite = useFavorites((state) => state.removeFavorite);

  const normalizedQuery = query.toLowerCase().trim();
  const { organizations } = useMyOrganizations();

  const { favoriteDrives, recentDrives, allDrives } = useMemo(() => {
    const activeDrives = drives.filter((drive) => !drive.isTrashed);
    const filtered = normalizedQuery
      ? activeDrives.filter((drive) => drive.name.toLowerCase().includes(normalizedQuery))
      : activeDrives;

    const favorites = filtered.filter((drive) => driveIds.has(drive.id));

    const sortedAll = [...filtered].sort((a, b) =>
      a.name.toLowerCase().localeCompare(b.name.toLowerCase())
    );

    const recent = sortedAll
      .filter((drive) => !driveIds.has(drive.id))
      .sort((a, b) => {
        const aTime = a.lastAccessedAt ? new Date(a.lastAccessedAt).getTime() : 0;
        const bTime = b.lastAccessedAt ? new Date(b.lastAccessedAt).getTime() : 0;
        return bTime - aTime;
      })
      .slice(0, RECENT_LIMIT);

    return { favoriteDrives: favorites, recentDrives: recent, allDrives: sortedAll };
  }, [drives, normalizedQuery, driveIds]);

  /**
   * DRV-9: the same drives, under an org header per organization and a Personal group. Only while
   * some accessible drive belongs to an org; otherwise null and the picker lists All drives.
   */
  const ownerGroups = useMemo<PickerGroup<Drive>[] | null>(() => {
    if (!allDrives.some((drive) => drive.orgId)) return null;
    return groupPickerDrives(allDrives, organizations);
  }, [allDrives, organizations]);

  const selectDrive = useCallback(
    (drive: Drive) => {
      setCurrentDrive(drive.id);
      // Home's calendar keeps its path between Home and All drives, so the pick folds a floating Imago itself.
      dispatch(transactions.foldImago, undefined);
      // Stay in the section you were in: a drive picked while looking at
      // files (or channels, tasks, calendar) opens on that drive's files.
      router.push(switchScopeHref(stageFor(address), drive.id, homeDriveId));
      // Optimistic, so "Recent" reorders before the server has heard about it.
      updateDrive(drive.id, { lastAccessedAt: new Date().toISOString() });
      fetchWithAuth(`/api/drives/${drive.id}/access`, { method: "POST" }).catch(() => {});
    },
    [router, address, homeDriveId, setCurrentDrive, updateDrive]
  );

  /**
   * All drives is a focus like any drive: it keeps the section you are in
   * (a drive's tasks → every drive's tasks) and clears the current drive,
   * which the sidebar's DriveSwitcher would otherwise only do on the next
   * URL change.
   */
  const selectAllDrives = useCallback(() => {
    setCurrentDrive(null);
    dispatch(transactions.foldImago, undefined);
    router.push(switchScopeHref(stageFor(address), null, homeDriveId));
  }, [router, address, homeDriveId, setCurrentDrive]);

  const isFavorite = useCallback((driveId: string) => driveIds.has(driveId), [driveIds]);

  const toggleFavorite = useCallback(
    async (driveId: string) => {
      try {
        if (driveIds.has(driveId)) {
          await removeFavorite(driveId, "drive");
        } else {
          await addFavorite(driveId, "drive");
        }
      } catch (error) {
        console.error("Error toggling favorite:", error);
      }
    },
    [driveIds, addFavorite, removeFavorite]
  );

  return {
    favoriteDrives,
    recentDrives,
    allDrives,
    ownerGroups,
    isSearching: normalizedQuery.length > 0,
    selectDrive,
    selectAllDrives,
    isFavorite,
    toggleFavorite,
  };
}
