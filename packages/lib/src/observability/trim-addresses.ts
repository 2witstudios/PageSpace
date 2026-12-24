/**
 * Shortens the addresses in reports and logs to what is useful for finding a fault: the path with
 * its secret parts named instead of shown, a few harmless query parameters, and no fragment. Pure, for every runtime.
 *
 * Query parameters are kept by an allowlist. A new one is left out until someone adds it here.
 */
export const HIDDEN = '[hidden]';

const KEPT_QUERY: ReadonlySet<string> = new Set(['limit', 'offset', 'page', 'sort', 'tab', 'view']);
const PLAIN_VALUE = /^[\w-]{1,24}$/;

/**
 * The app's routes with a part that is not for a report. In a report the part's own name stands in for it,
 * so the route stays readable and reports still group by it. One without a leading
 * slash may also stand further down a path.
 * `trim-addresses.guard.test.ts` fails for a route with such a part that is missing here.
 */
export const TOKEN_ROUTES = [
  '/auth/magic-link/[token]',
  '/invite/[token]',
  '/s/[token]',
  'local-envs/connect/[code]', // under the account pages now, elsewhere in older links
  '/api/notifications/unsubscribe/[token]',
  '/api/public/forms/[token]',
  '/api/share/[token]',
  '/api/webhooks/[token]',
] as const;

const isNamedPart = (part: string): boolean => part.startsWith('[');
const ROUTES = TOKEN_ROUTES.map((route) => {
  const startOnly = route.startsWith('/');
  return { parts: route.split('/').filter((part) => part !== ''), startOnly };
});

/** PageSpace's own tokens (`ps_<kind>_…`), wherever they turn up, also right after an encoded character. */
const OWN_TOKEN = /(^|[^a-z])ps_[a-z]+_[\w-]{16,}/gi;
const hideOwnTokens = (text: string): string => text.replace(OWN_TOKEN, `$1${HIDDEN}`);

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
/** The app's ids for pages, drives and the rest. */
const APP_ID = /^[a-z][a-z0-9]{23,24}$/;

/** Long, with digits among the letters, and either mixed case or one long run: not a word, a name or an id of ours. */
const looksRandom = (text: string): boolean =>
  /\d/.test(text) && !UUID.test(text) && !APP_ID.test(text)
  && ((/[a-z]/.test(text) && /[A-Z]/.test(text)) || /[a-z0-9]{28,}/i.test(text));

const hideRandom = (segment: string): string => {
  const hidden = segment.replace(/[\w-]{20,}/g, (run) => (looksRandom(run) ? HIDDEN : run));
  if (hidden !== segment || !segment.includes('%')) return hidden;
  try {
    const plain = decodeURIComponent(segment);
    return plain.replace(/[\w-]{20,}/g, (run) => (looksRandom(run) ? HIDDEN : run)) === plain ? segment : HIDDEN;
  } catch {
    return segment;
  }
};

const sameWord = (segment: string, word: string): boolean => {
  if (segment.toLowerCase() === word) return true;
  if (!segment.includes('%')) return false;
  try {
    return decodeURIComponent(segment).toLowerCase() === word;
  } catch {
    return false;
  }
};

/** A stored file's name is the hash of its bytes, which is how a storage fault is traced. */
const STORED_FILES: ReadonlySet<string> = new Set(['files', 'cache', 'chat-attachments']);
const FILE_HASH = /^[0-9a-f]{64}$/;

const trimPath = (path: string): string => {
  const origin = /^[a-z][a-z0-9+.-]*:\/\/[^/]*/i.exec(path)?.[0] ?? '';
  const segments = path.slice(origin.length).split('/');
  // Where the words are: `//` counts as one slash, as it does for the server.
  const filled = segments.flatMap((segment, index) => (segment === '' ? [] : [index]));
  const word = (at: number): string => segments[filled[at] ?? -1] ?? '';
  // Build output: its names are hashes, and a stack line is useless without them.
  if (word(0) === '_next') return path;

  const names = new Map<number, string>();
  for (let at = 0; at < filled.length; at += 1) {
    const isStart = at === 0 || /[.:]/.test(word(at - 1)) || (at === 1 && path.startsWith('//'));
    for (const { parts, startOnly } of ROUTES) {
      if ((startOnly && !isStart) || at + parts.length > filled.length) continue;
      if (!parts.every((part, offset) => isNamedPart(part) || sameWord(word(at + offset), part))) continue;
      parts.forEach((part, offset) => { if (isNamedPart(part)) names.set(filled[at + offset] ?? -1, part); });
    }
  }
  return origin + segments.map((segment, index) => {
    const name = names.get(index);
    if (name !== undefined) return name;
    if (FILE_HASH.test(segment) && STORED_FILES.has(segments[index - 1] ?? '')) return segment;
    return hideRandom(segment);
  }).join('/');
};

/** A query without its `?`. */
export const trimQuery = (query: string): string => {
  const kept = query.split('&').filter((pair) => {
    const at = pair.indexOf('=');
    return at > 0 && KEPT_QUERY.has(pair.slice(0, at)) && PLAIN_VALUE.test(pair.slice(at + 1));
  });
  return kept.join('&');
};

/** `user:password@` in front of a host. */
const CREDENTIALS = /^([a-z][a-z0-9+.-]*:\/\/)[^/]*@/i;

/** One address: absolute, or a path. */
export function trimAddress(address: string): string {
  const [beforeFragment] = address.split('#', 1);
  const at = beforeFragment.indexOf('?');
  const path = (at < 0 ? beforeFragment : beforeFragment.slice(0, at)).replace(CREDENTIALS, '$1');
  const query = at < 0 ? '' : trimQuery(beforeFragment.slice(at + 1));
  const trimmed = hideOwnTokens(trimPath(path));
  return query === '' ? trimmed : `${trimmed}?${query}`;
}

/** Any address inside a sentence, a stack line or a log line. An apostrophe can be part of a query: encoding leaves it as it is. */
const ADDRESS_IN_TEXT = /(?:[a-z][a-z0-9+.-]{0,30}:\/)?\/(?:[^\s"'`<>\\?#]|'(?=[\w%]))*(?:[?#][^\s"`<>\\]*)?/gi;
/** The same with its slashes encoded, as one address carries another. */
const ENCODED_ADDRESS = /(?:[a-z]{2,10}%3a)?%2f[^\s"'`<>\\/?&]*/gi;
/** A query behind a name without a path: `example.com?a=b`. */
const BARE_QUERY = /([\w\]])\?([\w.-]{1,60}=[^\s"`<>\\]*)/g;
/** What stands before the hash in a storage key, which has no slash in front. */
const STORED_FILE_BEFORE = /(?:files|cache|chat-attachments)$/;

/** How Sentry writes the element of a click or a timing: `button[aria-label="Actions for …"]`. What a label says stays out. */
const LABEL_IN_TEXT = /\[(aria-label|title|alt|placeholder|value)="[\s\S]*?(?:"\]|$)/g;

export function trimAddresses(text: string): string {
  if (/^[?#]\S*$/.test(text)) {
    const query = text.startsWith('?') ? trimQuery(text.slice(1).split('#', 1)[0]) : '';
    return query === '' ? '' : `?${query}`;
  }
  const trimmed = text.replace(LABEL_IN_TEXT, '[$1]').replace(ADDRESS_IN_TEXT, (address: string, offset: number, whole: string) => {
    // A stack line ends in `:line:column)`, an issue in its number and a sentence in its own marks; all outlive what is in front of them.
    const end = /(?:#\d{1,5}|:\d{1,9}:\d{1,9})?[),.;:!']{0,3}$/.exec(address)?.[0] ?? '';
    const folder = STORED_FILE_BEFORE.exec(whole.slice(Math.max(0, offset - 16), offset))?.[0] ?? '';
    const lead = folder === '' ? '' : `/${folder}`;
    return trimAddress(lead + address.slice(0, address.length - end.length)).slice(lead.length) + end;
  }).replace(ENCODED_ADDRESS, (address) => {
    try {
      const plain = decodeURIComponent(address);
      const short = trimAddress(plain);
      return short === plain ? address : short;
    } catch {
      return HIDDEN;
    }
  }).replace(BARE_QUERY, (_, before: string, query: string) => {
    const kept = trimQuery(query);
    return kept === '' ? before : `${before}?${kept}`;
  });
  return hideOwnTokens(trimmed);
}

/** Fields that hold a query or a fragment on its own, without the address around it. */
const QUERY_FIELDS: ReadonlySet<string> = new Set(['query_string', 'http.query', 'url.query', 'http.fragment', 'url.fragment']);
/** Fields that hold one whole address, whatever characters are in it. */
const ADDRESS_FIELDS: ReadonlySet<string> = new Set(['url', 'href', 'from', 'to', 'path', 'endpoint', 'referrer', 'http.url', 'url.full', 'http.target']);
const STARTS_AS_ADDRESS = /^(?:[a-z][a-z0-9+.-]*:\/)?\//i;
/** Request headers that say something about a fault. The others can hold a whole page address, encoded or not, or a key. */
const KEPT_HEADERS: ReadonlySet<string> = new Set([
  'accept', 'accept-language', 'content-length', 'content-type', 'host', 'origin', 'referer', 'user-agent', 'x-request-id',
]);
const HEADER_FIELD = /^http\.(?:request|response)\.header\.(.+)$/;
const isKeptHeader = (name: string): boolean => KEPT_HEADERS.has(name.toLowerCase().replace(/_/g, '-'));
/** Program text and page styles, where a slash is seldom an address and a cut would break the rest. */
const NOT_ADDRESSES: ReadonlySet<string> = new Set(['context_line', 'pre_context', 'post_context', '_cssText', 'cssText', 'style', 'class']);

const isPlain = (value: object): boolean => {
  const prototype = Object.getPrototypeOf(value);
  return prototype === null || prototype === Object.prototype;
};

/** A copy of a report with every address in it shortened. */
export function trimReport<T>(report: T): T {
  const copies = new WeakMap<object, unknown>();
  const trim = (value: unknown, field: string | null): unknown => {
    if (field !== null && NOT_ADDRESSES.has(field)) return value;
    if (field !== null && QUERY_FIELDS.has(field)) return typeof value === 'string' ? trimQuery(value.replace(/^[?#]/, '')) : undefined;
    if (typeof value === 'string') {
      return field !== null && ADDRESS_FIELDS.has(field) && STARTS_AS_ADDRESS.test(value) ? trimAddress(value) : trimAddresses(value);
    }
    if (typeof value !== 'object' || value === null) return value;
    const done = copies.get(value);
    if (done !== undefined) return done;
    if (Array.isArray(value)) {
      const copy: unknown[] = [];
      copies.set(value, copy);
      for (const item of value) copy.push(trim(item, null));
      return copy;
    }
    if (!isPlain(value)) return value;
    const copy: Record<string, unknown> = {};
    copies.set(value, copy);
    for (const [name, item] of Object.entries(value)) {
      const header = field === 'headers' ? name : HEADER_FIELD.exec(name)?.[1];
      if (header !== undefined && !isKeptHeader(header)) continue;
      copy[name.includes('/') ? trimAddresses(name) : name] = trim(item, name);
    }
    return copy;
  };
  return trim(report, null) as T;
}
