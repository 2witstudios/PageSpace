// Browser leaf (no imports): shared by apps/web and apps/imago.
//
// Capacitor's App.getLaunchUrl() answers with the link the app was opened by for the
// whole life of the process: iOS keeps the last link (ApplicationDelegateProxy.lastURL),
// Android the launch intent's (Bridge.intentUri), and neither is ever cleared. Imago and
// the sign-in, invite and magic-link pages are separate documents, each reading it when it
// mounts, so "already opened" has to outlive the document. sessionStorage does exactly
// that: shared by both apps on one origin, gone when the app's WebView is.

/** sessionStorage key. A set, not the last link: Android still reports the first after a second. */
export const HANDLED_DEEP_LINKS_KEY = 'ps_handled_deep_links';

type DeepLinkStorage = {
  readonly getItem: (key: string) => string | null;
  readonly setItem: (key: string, value: string) => void;
};

/** FNV-1a. A magic link's path is a credential, so its fingerprint is stored, never the link. */
const fingerprint = (url: string): string => {
  let hash = 0x811c9dc5;
  for (let i = 0; i < url.length; i += 1) {
    hash = Math.imul(hash ^ url.charCodeAt(i), 0x01000193);
  }
  return (hash >>> 0).toString(16);
};

const readHandled = (storage: DeepLinkStorage | null): readonly string[] => {
  try {
    const parsed: unknown = JSON.parse(storage?.getItem(HANDLED_DEEP_LINKS_KEY) ?? '[]');
    return Array.isArray(parsed) ? parsed.filter((entry): entry is string => typeof entry === 'string') : [];
  } catch {
    return [];
  }
};

/** True when an earlier document of this app session already opened `url`. */
export function wasDeepLinkHandled(storage: DeepLinkStorage | null, url: string): boolean {
  return readHandled(storage).includes(fingerprint(url));
}

/** Remember that `url` was opened. Best effort: without storage, links still open. */
export function markDeepLinkHandled(storage: DeepLinkStorage | null, url: string): void {
  try {
    const handled = new Set([...readHandled(storage), fingerprint(url)]);
    storage?.setItem(HANDLED_DEEP_LINKS_KEY, JSON.stringify([...handled]));
  } catch {
    // No storage, or it is full: the link still opens, it just can't be remembered.
  }
}

/** This tab's sessionStorage, or null where reading it throws. */
export function deepLinkStorage(): DeepLinkStorage | null {
  try {
    return globalThis.sessionStorage ?? null;
  } catch {
    return null;
  }
}
