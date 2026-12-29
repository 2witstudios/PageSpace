import { fetchWithAuth } from '@/lib/auth/auth-fetch';

/** The app refused to give a URL. Asking again gives the same answer, unlike a failed fetch from storage. */
export class FileUnavailableError extends Error {
  constructor(status: number) {
    super(status === 403 ? 'You do not have access to this file' : `Failed to open the file: ${status}`);
    this.name = 'FileUnavailableError';
  }
}

async function storageUrl(path: string): Promise<string> {
  const response = await fetchWithAuth(path, { headers: { Accept: 'application/json' } });
  if (response.status >= 400 && response.status < 500) throw new FileUnavailableError(response.status);
  if (!response.ok) throw new Error(`Failed to open the file: ${response.status}`);
  return ((await response.json()) as { url: string }).url;
}

/** A short-lived URL to the stored file. */
export const fileViewUrl = (fileId: string): Promise<string> => storageUrl(`/api/files/${fileId}/view`);

/**
 * Hand a stored file to the browser's own download: it goes to disk as it
 * arrives, whatever its size, and storage names it. `name` is for an attachment,
 * which has no page to take it from.
 */
export async function downloadFile(fileId: string, name?: string): Promise<void> {
  const url = await storageUrl(`/api/files/${fileId}/download${name ? `?filename=${encodeURIComponent(name)}` : ''}`);
  await expectServed(url);
  const link = document.createElement('a');
  link.href = url;
  document.body.appendChild(link);
  withoutLeaveWarning(() => link.click());
  link.remove();
}

/**
 * A download that storage refuses, or that finds no connection, would replace the
 * app with an error page, and lose an upload or unsaved text. So ask first.
 */
async function expectServed(url: string): Promise<void> {
  const asked = new AbortController();
  try {
    const response = await fetch(url, { cache: 'no-store', signal: asked.signal }).catch(() => {
      throw new Error('The file could not be reached. Check your connection and try again.');
    });
    if (!response.ok) throw new Error(`Storage did not send the file: ${response.status}`);
  } finally {
    // The answer is enough: none of the file is read here.
    asked.abort();
  }
}

/** The browser asks before leaving a page with an upload or unsaved text, though a download leaves nothing. */
function withoutLeaveWarning(navigate: () => void): void {
  const silence = (event: Event) => event.stopImmediatePropagation();
  window.addEventListener('beforeunload', silence, { capture: true });
  navigate();
  // The event comes just after the click, or not at all.
  setTimeout(() => window.removeEventListener('beforeunload', silence, { capture: true }), 1000);
}
