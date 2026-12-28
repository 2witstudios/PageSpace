/**
 * Edits and deletions shown before the server has answered, so that one it refuses can be undone.
 *
 * Each row carries what an unsaved change covers, so undoing one restores this message's own text and
 * nothing else: a reaction or reply that arrived meanwhile stays, and so does a newer edit. All of
 * these are safe to make twice, as a refresh requires (see `useChannelMessages`).
 */

/** What an unsaved edit covers: the fields it replaced, and any earlier edit under it. */
interface CoveredText {
  edit: string;
  fields: Record<string, unknown>;
  under?: CoveredText;
}

export interface UnsavedMarks {
  unsavedEdit?: CoveredText;
  unsavedDeletion?: true;
}

type Row = UnsavedMarks & { id: string };

const changeRow = <T extends Row>(rows: T[], id: string, change: (row: T) => T): T[] =>
  rows.map((row) => (row.id === id ? change(row) : row));

const covers = (covered: CoveredText | undefined, edit: string): boolean =>
  covered !== undefined && (covered.edit === edit || covers(covered.under, edit));

/** Shows an edit the server has not answered. `edit` names it, for `undoEdit`. */
export const showEdit = <T extends Row>(rows: T[], id: string, edit: string, fields: Partial<T>): T[] =>
  changeRow(rows, id, (row) => {
    if (covers(row.unsavedEdit, edit)) return row;
    const replaced = Object.fromEntries(Object.keys(fields).map((name) => [name, row[name as keyof T]]));
    return { ...row, ...fields, unsavedEdit: { edit, fields: replaced, under: row.unsavedEdit } };
  });

/** An edit as the server stored it: newer than every edit still on its way, so none of those is undone over it. */
export const showStoredEdit = <T extends Row>(rows: T[], id: string, fields: Partial<T>): T[] =>
  changeRow(rows, id, (row) => ({ ...row, ...fields, unsavedEdit: undefined }));

/** `covered` without `edit`. The edit above it now covers what `edit` did. */
const uncover = (covered: CoveredText, edit: string): CoveredText => {
  if (!covered.under) return covered;
  return covered.under.edit === edit
    ? { ...covered, fields: covered.under.fields, under: covered.under.under }
    : { ...covered, under: uncover(covered.under, edit) };
};

/** Takes a refused edit back, unless a stored one has replaced it since. */
export const undoEdit = <T extends Row>(rows: T[], id: string, edit: string): T[] =>
  changeRow(rows, id, (row) => {
    const covered = row.unsavedEdit;
    if (!covered || !covers(covered, edit)) return row;
    return covered.edit === edit
      ? { ...row, ...covered.fields, unsavedEdit: covered.under }
      : { ...row, unsavedEdit: uncover(covered, edit) };
  });

/** Hides a message whose deletion the server has not answered. It stays in the list, so it keeps its place and its changes. */
export const hideDeleted = <T extends Row>(rows: T[], id: string): T[] =>
  changeRow(rows, id, (row) => ({ ...row, unsavedDeletion: true }));

/** Shows a message again whose deletion was refused; nothing when it is gone by now. */
export const undoDelete = <T extends Row>(rows: T[], id: string): T[] =>
  changeRow(rows, id, (row) => ({ ...row, unsavedDeletion: undefined }));

export const withoutMessage = <T extends Row>(rows: T[], id: string): T[] => rows.filter((row) => row.id !== id);

export const isOnScreen = (row: UnsavedMarks): boolean => !row.unsavedDeletion;

/** The server has no such message: somebody else deleted it first. */
export const isGone = (error: unknown): boolean => error instanceof Error && 'status' in error && error.status === 404;
