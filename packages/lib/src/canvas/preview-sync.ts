export type CanvasSnapshot = {
  contentRevision: number;
  content?: string;
  contentMode?: 'html' | 'markdown';
};

export type CanvasEditorBaseline = {
  revision: number | undefined;
  canAdopt: boolean;
};

export function newestCanvasRevision(first?: number, second?: number): number | undefined {
  if (first === undefined) return second;
  if (second === undefined) return first;
  return Math.max(first, second);
}

export function planCanvasSnapshot(
  snapshot: CanvasSnapshot,
  observedRevision: number | undefined,
  editor: CanvasEditorBaseline,
) {
  const revision = Math.max(snapshot.contentRevision, observedRevision ?? -1, editor.revision ?? -1);
  return {
    revision,
    adopt: editor.canAdopt &&
      typeof snapshot.content === 'string' &&
      snapshot.contentRevision === revision &&
      snapshot.contentRevision > (editor.revision ?? -1),
  };
}
