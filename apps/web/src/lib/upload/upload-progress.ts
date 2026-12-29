import { toast } from 'sonner';

/** What an upload tells the person who started it. */
export type UploadProgress = { phase: 'uploading'; percent: number } | { phase: 'checking' };

export interface UploadOptions {
  onProgress?: (progress: UploadProgress) => void;
  /** Aborting stops the upload and drops what was sent. */
  signal?: AbortSignal;
}

export class UploadCancelledError extends Error {
  constructor() {
    super('Upload cancelled');
    this.name = 'UploadCancelledError';
  }
}

export const isUploadCancelled = (error: unknown): boolean => error instanceof UploadCancelledError;

export function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw new UploadCancelledError();
}

/** Short uploads finish before a toast is worth showing. */
const SHOW_AFTER_MS = 800;

let sending = 0;
const warnBeforeLeaving = (event: BeforeUnloadEvent) => event.preventDefault();

/** While any upload is still sending bytes, closing the page asks first: they would be lost. */
export function holdPageOpen(): () => void {
  if (typeof window === 'undefined') return () => undefined;
  if (sending++ === 0) window.addEventListener('beforeunload', warnBeforeLeaving);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    if (--sending === 0) window.removeEventListener('beforeunload', warnBeforeLeaving);
  };
}

/** Run an upload with a toast that follows it and can cancel it. The caller reports how it ended. */
export async function withUploadToast<T>(name: string, upload: (options: Required<UploadOptions>) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  const startedAt = Date.now();
  const release = holdPageOpen();
  let id: string | number | undefined;
  let progress: UploadProgress = { phase: 'uploading', percent: 0 };

  const show = () => {
    const checking = progress.phase === 'checking';
    id = toast.loading(checking ? 'Checking file…' : `Uploading ${progress.phase === 'uploading' ? progress.percent : 100}%`, {
      id,
      description: name,
      duration: Infinity,
      action: { label: 'Cancel', onClick: () => controller.abort() },
    });
  };
  const timer = setTimeout(show, SHOW_AFTER_MS);

  try {
    return await upload({
      signal: controller.signal,
      onProgress: (next) => {
        const changed = next.phase !== progress.phase || (next.phase === 'uploading' && progress.phase === 'uploading' && next.percent !== progress.percent);
        progress = next;
        // Everything is in storage: leaving now loses nothing.
        if (next.phase === 'checking') release();
        if (changed && !controller.signal.aborted && Date.now() - startedAt >= SHOW_AFTER_MS) show();
      },
    });
  } finally {
    clearTimeout(timer);
    release();
    if (id !== undefined) toast.dismiss(id);
  }
}
