import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import { Drive } from '@pagespace/lib/types';
import { fetchWithAuth } from '@/lib/auth/auth-fetch';
import { onPersonChange, onSessionEnd, sessionGuard } from '@/lib/auth/session-end';
export type { Drive };

interface DriveState {
  drives: Drive[];
  currentDriveId: string | null;
  isLoading: boolean;
  /** The last fetchDrives failed. The list may still hold what an earlier read found. */
  loadFailed: boolean;
  lastFetched: number;
  /** Whether a screen wants the trashed drives too. While it does, every read asks for them. */
  withTrash: boolean;
  fetchDrives: (includeTrash?: boolean, forceRefresh?: boolean) => Promise<void>;
  /**
   * Reads a loaded list again without isLoading, which screens answer by replacing themselves with
   * a skeleton, losing whatever was typed in them. Does nothing before a first load.
   */
  refreshDrives: () => Promise<void>;
  /** For a screen that is left: takes the trashed drives out of the list and stops asking for them. */
  dropTrash: () => void;
  addDrive: (drive: Drive) => void;
  removeDrive: (driveId: string) => void;
  updateDrive: (driveId: string, updates: Partial<Drive>) => void;
  setCurrentDrive: (driveId: string | null) => void;
  reset: () => void;
}

const CACHE_DURATION = 5 * 60 * 1000; // 5 minutes

async function readDrives(includeTrash: boolean): Promise<Drive[]> {
  const response = await fetchWithAuth(includeTrash ? '/api/drives?includeTrash=true' : '/api/drives');
  if (!response.ok) {
    throw new Error('Failed to fetch drives');
  }
  return response.json();
}

/** An answer can arrive after the screen that wanted its trashed drives was left. */
const wanted = (drives: Drive[], withTrash: boolean): Drive[] => (withTrash ? drives : drives.filter((drive) => !drive.isTrashed));

/** Reads can answer out of order: an answer older than the one shown is dropped. */
let reads = 0;
let shown = 0;
const isNewest = (read: number): boolean => {
  if (read < shown) return false;
  shown = read;
  return true;
};

/** Only the newest fetchDrives says whether the list is loading or could not be loaded. */
let loads = 0;

export const useDriveStore = create<DriveState>()(
  persist(
    (set, get) => ({
      drives: [],
      currentDriveId: null,
      isLoading: false,
      loadFailed: false,
      lastFetched: 0,
      withTrash: false,
      fetchDrives: async (includeTrash = false, forceRefresh = false) => {
        const state = get();
        const now = Date.now();
        
        // Skip fetch if recently fetched and we have data (unless force refresh)
        if (!forceRefresh && state.drives.length > 0 && (now - state.lastFetched) < CACHE_DURATION) {
          return;
        }
        
        const read = ++reads;
        const load = ++loads;
        const sameSession = sessionGuard();
        const withTrash = includeTrash || state.withTrash;
        set({ isLoading: true, loadFailed: false, withTrash });
        try {
          const drives = wanted(await readDrives(withTrash), get().withTrash);
          if (!sameSession()) return;
          if (isNewest(read)) set({ drives, lastFetched: now, loadFailed: false });
          if (load === loads) set({ isLoading: false });
        } catch (error) {
          console.error(error);
          // A refresh sent later may have been answered already: then there is a list to show.
          if (sameSession() && load === loads) set({ isLoading: false, loadFailed: read > shown });
        }
      },
      refreshDrives: async () => {
        const { lastFetched, isLoading, withTrash } = get();
        // A first load still under way may have been answered before the change this refresh is for.
        if (lastFetched === 0 && !isLoading) return;
        const now = Date.now();
        const read = ++reads;
        const sameSession = sessionGuard();
        try {
          const drives = wanted(await readDrives(withTrash), get().withTrash);
          if (sameSession() && isNewest(read)) set({ drives, lastFetched: now, loadFailed: false });
        } catch (error) {
          console.error(error);
        }
      },
      dropTrash: () => set((state) => ({ withTrash: false, drives: wanted(state.drives, false) })),
      addDrive: (drive: Drive) => set((state) => ({
        drives: [...state.drives, drive],
        lastFetched: Date.now()
      })),
      removeDrive: (driveId: string) => set((state) => ({
        drives: state.drives.filter(d => d.id !== driveId),
        lastFetched: Date.now()
      })),
      updateDrive: (driveId: string, updates: Partial<Drive>) => set((state) => ({
        drives: state.drives.map(d => d.id === driveId ? { ...d, ...updates } : d),
        lastFetched: Date.now()
      })),
      setCurrentDrive: (driveId: string | null) => set({ currentDriveId: driveId }),
      reset: () => set({ drives: [], lastFetched: 0, currentDriveId: null, isLoading: false, loadFailed: false, withTrash: false }),
    }),
    {
      name: 'drive-storage',
      partialize: (state) => ({
        drives: state.drives,
        lastFetched: state.lastFetched,
        currentDriveId: state.currentDriveId,
      }),
    }
  )
);

onSessionEnd(() => useDriveStore.getState().reset());
onPersonChange(() => {
  const { withTrash, currentDriveId, reset, fetchDrives, setCurrentDrive } = useDriveStore.getState();
  reset();
  // The current drive follows the address, which has not changed.
  setCurrentDrive(currentDriveId);
  void fetchDrives(withTrash, true);
});
