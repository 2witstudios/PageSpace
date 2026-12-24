import { create } from 'zustand';
import { onPagePersonChange } from '@/lib/auth/session-end';
import { useDirtyStore } from './useDirtyStore';
import type { DocumentConflict } from '@/lib/documents/conflict-resolution';

export interface DocumentState {
  id: string;
  content: string;
  contentMode: 'html' | 'markdown';
  isDirty: boolean;
  lastSaved: number;
  lastUpdateTime: number;
  saveTimeout?: NodeJS.Timeout;
  /** The content revision this text was made against: what the next save is checked by. */
  contentRevision?: number;
  /**
   * Text sent in a save that never got an answer. It may have been stored, so a
   * later refusal naming exactly this text is this client's own save.
   */
  unconfirmedContent?: string;
  unconfirmedContentMode?: 'html' | 'markdown';
}

export interface DocumentManagerState {
  documents: Map<string, DocumentState>;
  activeDocumentId: string | null;
  savingDocuments: Set<string>;
  /**
   * Server copies parked by a 409 while the user decides what to keep.
   * Deliberately NOT merged into `documents` — an entry here means the local
   * buffer is still the user's own text and autosave is paused for that page.
   */
  conflicts: Map<string, DocumentConflict>;
  /**
   * Pages with a conflict resolution currently in flight. Store-level, not
   * per-hook state: a page can be mounted by more than one view at once (the
   * centre panel and an agent pane via PagePaneView), and each would otherwise
   * hold its own boolean — leaving one banner's buttons live while the other's
   * are disabled, so two resolutions could fire the same expected revision.
   */
  resolvingConflicts: Set<string>;

  upsertDocument: (pageId: string, content: string, contentMode: 'html' | 'markdown', contentRevision?: number) => void;
  updateDocument: (pageId: string, updates: Partial<DocumentState>) => void;
  getDocument: (pageId: string) => DocumentState | undefined;
  setActiveDocument: (pageId: string | null) => void;
  getActiveDocument: () => DocumentState | undefined;
  markAsSaving: (pageId: string) => void;
  markAsSaved: (pageId: string) => void;
  clearDocument: (pageId: string) => void;
  clearAllDocuments: () => void;
  setConflict: (pageId: string, conflict: DocumentConflict) => void;
  clearConflict: (pageId: string) => void;
  setResolvingConflict: (pageId: string, resolving: boolean) => void;
}

/** Content revisions only rise, so a lower one describes a copy that has been replaced. */
export const isOlderContentRevision = (incoming: number | undefined, held: number | undefined): boolean =>
  incoming !== undefined && held !== undefined && incoming < held;

export const useDocumentManagerStore = create<DocumentManagerState>((set, get) => ({
  documents: new Map(),
  activeDocumentId: null,
  savingDocuments: new Set(),
  conflicts: new Map(),
  resolvingConflicts: new Set(),

  upsertDocument: (pageId, content, contentMode, contentRevision) => {
    const state = get();
    const existing = state.documents.get(pageId);
    const now = Date.now();

    if (existing?.isDirty) {
      // Unsaved edits are kept, and so is the revision they were made against.
      // Taking a newer one here would tell the next save its text was based on
      // content it has never seen, and it would silently overwrite that content
      // instead of being refused. Only a document with no revision yet takes one.
      if (existing.contentRevision !== undefined || contentRevision === undefined) return;
      const newDocuments = new Map(state.documents);
      newDocuments.set(pageId, { ...existing, contentRevision });
      set({ documents: newDocuments });
      return;
    }

    // A slow load must not undo what has happened since it set out: a save that
    // answered first has already moved this document on.
    if (isOlderContentRevision(contentRevision, existing?.contentRevision)) return;

    const newDocuments = new Map(state.documents);
    newDocuments.set(pageId, {
      id: pageId,
      content,
      contentMode,
      isDirty: false,
      lastSaved: now,
      lastUpdateTime: now,
      ...(existing?.saveTimeout ? { saveTimeout: existing.saveTimeout } : {}),
      ...(contentRevision !== undefined ? { contentRevision } : {}),
    });

    set({ documents: newDocuments });
  },

  updateDocument: (pageId, updates) => {
    const state = get();
    const document = state.documents.get(pageId);

    if (document) {
      const newDocuments = new Map(state.documents);
      newDocuments.set(pageId, { ...document, ...updates });
      set({ documents: newDocuments });
    }
  },

  getDocument: (pageId) => {
    return get().documents.get(pageId);
  },

  setActiveDocument: (pageId) => {
    set({ activeDocumentId: pageId });
  },

  getActiveDocument: () => {
    const state = get();
    if (!state.activeDocumentId) return undefined;
    return state.documents.get(state.activeDocumentId);
  },

  markAsSaving: (pageId) => {
    const state = get();
    const newSaving = new Set(state.savingDocuments);
    newSaving.add(pageId);
    set({ savingDocuments: newSaving });
  },

  markAsSaved: (pageId) => {
    const state = get();
    const newSaving = new Set(state.savingDocuments);
    newSaving.delete(pageId);
    set({ savingDocuments: newSaving });
    get().updateDocument(pageId, { isDirty: false, lastSaved: Date.now() });
  },

  clearDocument: (pageId) => {
    const state = get();
    const newDocuments = new Map(state.documents);
    newDocuments.delete(pageId);

    const newSaving = new Set(state.savingDocuments);
    newSaving.delete(pageId);

    const newConflicts = new Map(state.conflicts);
    newConflicts.delete(pageId);

    const newResolving = new Set(state.resolvingConflicts);
    newResolving.delete(pageId);

    set({
      documents: newDocuments,
      savingDocuments: newSaving,
      conflicts: newConflicts,
      resolvingConflicts: newResolving,
      activeDocumentId: state.activeDocumentId === pageId ? null : state.activeDocumentId,
    });
  },

  clearAllDocuments: () => {
    set({
      documents: new Map(),
      activeDocumentId: null,
      savingDocuments: new Set(),
      conflicts: new Map(),
      resolvingConflicts: new Set(),
    });
  },

  setConflict: (pageId, conflict) => {
    const newConflicts = new Map(get().conflicts);
    newConflicts.set(pageId, conflict);
    set({ conflicts: newConflicts });
  },

  setResolvingConflict: (pageId, resolving) => {
    const state = get();
    if (state.resolvingConflicts.has(pageId) === resolving) return;
    const next = new Set(state.resolvingConflicts);
    if (resolving) next.add(pageId);
    else next.delete(pageId);
    set({ resolvingConflicts: next });
  },

  clearConflict: (pageId) => {
    const state = get();
    if (!state.conflicts.has(pageId)) return;
    const newConflicts = new Map(state.conflicts);
    newConflicts.delete(pageId);
    set({ conflicts: newConflicts });
  },
}));

// Someone else signed in: unsaved text is not theirs, and a save that is still waiting would go out as them.
onPagePersonChange(() => {
  const { documents, clearAllDocuments } = useDocumentManagerStore.getState();
  for (const { saveTimeout } of documents.values()) clearTimeout(saveTimeout);
  clearAllDocuments();
  useDirtyStore.getState().clearAllDirty();
});
