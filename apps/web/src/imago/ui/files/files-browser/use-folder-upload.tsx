'use client';

// Files into a folder, by the Upload files picker or dropped from the desktop: the folder page
// and the files browser share it. A drop counts the files while they are over the folder, so the
// view can say how many would go in.

import { useRef, useState, type ChangeEvent, type DragEvent, type ReactNode } from 'react';
import { toast } from 'sonner';
import { useApiClient } from '@/imago/api/swr-provider';
import { ApiError } from '@/imago/api/errors';
import { uploadFiles } from './files-browser-actions';

export type FileDropHandlers = {
  readonly onDragEnter: (event: DragEvent<HTMLElement>) => void;
  readonly onDragOver: (event: DragEvent<HTMLElement>) => void;
  readonly onDragLeave: (event: DragEvent<HTMLElement>) => void;
  readonly onDrop: (event: DragEvent<HTMLElement>) => void;
};

export type FolderUpload = {
  /** Files being dragged over the folder; zero when none are. */
  readonly dropCount: number;
  readonly dropHandlers: FileDropHandlers;
  /** The hidden file input the Upload files buttons open. */
  readonly picker: ReactNode;
  /** Void action: opens the file picker. */
  readonly openPicker: () => void;
  /** What the last upload could not do, if anything. */
  readonly notice: string | null;
};

const carriesFiles = (event: DragEvent<HTMLElement>): boolean =>
  Array.from(event.dataTransfer?.types ?? []).includes('Files');

const fileCountOf = (event: DragEvent<HTMLElement>): number =>
  Array.from(event.dataTransfer.items ?? []).filter((item) => item.kind === 'file').length;

export function useFolderUpload({
  driveId,
  parentId,
  uploaded,
}: {
  readonly driveId: string;
  /** The folder files go into; null for the top of the drive. */
  readonly parentId: string | null;
  /** Void action: the folder reloads once files are in. */
  readonly uploaded: () => void;
}): FolderUpload {
  const client = useApiClient();
  const [dropCount, setDropCount] = useState(0);
  const [notice, setNotice] = useState<string | null>(null);
  const input = useRef<HTMLInputElement>(null);

  const upload = async (files: readonly File[]): Promise<void> => {
    setNotice(null);
    try {
      const outcome = await uploadFiles(client, files, { driveId, parentId });
      if (outcome.uploaded > 0) toast.success(`Successfully uploaded ${outcome.uploaded} of ${files.length} file(s)`);
      if (outcome.failed.length > 0) setNotice(`Could not upload ${outcome.failed.join(', ')}.`);
      uploaded();
    } catch (failure) {
      setNotice(failure instanceof ApiError ? failure.message : 'Could not upload these files.');
    }
  };

  const onPicked = (event: ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(event.currentTarget.files ?? []);
    event.currentTarget.value = '';
    void upload(files);
  };

  const dropHandlers: FileDropHandlers = {
    onDragEnter: (event) => {
      if (!carriesFiles(event)) return;
      event.preventDefault();
      setDropCount(Math.max(fileCountOf(event), 1));
    },
    onDragOver: (event) => {
      if (!carriesFiles(event)) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = 'copy';
    },
    onDragLeave: (event) => {
      if (!carriesFiles(event)) return;
      const next = event.relatedTarget;
      if (!(next instanceof Node) || !event.currentTarget.contains(next)) setDropCount(0);
    },
    onDrop: (event) => {
      if (!carriesFiles(event)) return;
      event.preventDefault();
      setDropCount(0);
      void upload(Array.from(event.dataTransfer.files));
    },
  };

  return {
    dropCount,
    dropHandlers,
    picker: <input ref={input} type="file" multiple hidden data-picker="" onChange={onPicked} aria-label="Upload files" />,
    openPicker: () => input.current?.click(),
    notice,
  };
}
