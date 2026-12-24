/**
 * Shortens the addresses in reports and logs to what is useful for finding a fault: the path without
 * its variable secrets, a few harmless query parameters, and no fragment. Pure, for every runtime.
 *
 * Query parameters are kept by an allowlist. A new one is left out until someone adds it here.
 */
export const HIDDEN = '[hidden]';

const KEPT_QUERY: ReadonlySet<string> = new Set(['limit', 'offset', 'page', 'sort', 'tab', 'view']);
const PLAIN_VALUE = /^[\w-]{1,24}$/;

/** Paths whose next part is not for a report. `trim-addresses.guard.test.ts` holds every route folder to this list. */
const HIDDEN_AFTER = [
  'auth/magic-link', 'invite', 's', 'local-envs/connect',
  'api/webhooks', 'api/share', 'api/public/forms', 'api/notifications/unsubscribe',
];
// A route's own name for the part (`[token]`, `:token`) stays: reports are grouped by it.
const HIDDEN_PART = new RegExp(`(/(?:${HIDDEN_AFTER.join('|')})/)(?![[:])[^/]+`, 'gi');
/** PageSpace's own tokens (`ps_<kind>_…`), wherever they turn up. */
const OWN_TOKEN = /\bps_[a-z]+_[\w-]{16,}/g;

const trimQuery = (query: string): string => {
  const kept = query.split('&').filter((pair) => {
    const [name, value = ''] = pair.split('=');
    return KEPT_QUERY.has(name) && PLAIN_VALUE.test(value);
  });
  return kept.join('&');
};

/** `user:password@` in front of a host. */
const CREDENTIALS = /^([a-z][a-z0-9+.-]*:\/\/)[^/@]*@/i;

/** One address: absolute, or a path. */
export function trimAddress(address: string): string {
  const [beforeFragment] = address.split('#', 1);
  const at = beforeFragment.indexOf('?');
  const path = (at < 0 ? beforeFragment : beforeFragment.slice(0, at)).replace(CREDENTIALS, '$1').replace(HIDDEN_PART, `$1${HIDDEN}`).replace(OWN_TOKEN, HIDDEN);
  const query = at < 0 ? '' : trimQuery(beforeFragment.slice(at + 1));
  return query === '' ? path : `${path}?${query}`;
}

/** Any address inside a sentence, a stack line or a log line. */
const ADDRESS_IN_TEXT = /(?:[a-z][a-z0-9+.-]*:\/)?\/[^\s"'`<>\\]*/gi;

/** How Sentry writes the element of a click or a timing: `button[aria-label="Actions for …"]`. What a label says stays out. */
const LABEL_IN_TEXT = /\[(aria-label|title|alt|placeholder|value)="[\s\S]*?(?:"\]|$)/g;

export function trimAddresses(text: string): string {
  if (/^[?#]\S*$/.test(text)) {
    const query = text.startsWith('?') ? trimQuery(text.slice(1).split('#', 1)[0]) : '';
    return query === '' ? '' : `?${query}`;
  }
  return text.replace(LABEL_IN_TEXT, '[$1]').replace(ADDRESS_IN_TEXT, (address) => {
    // A stack line ends in `:line:column)`, which must outlive the query in front of it.
    const position = /(?::\d+){2}\)?$/.exec(address)?.[0] ?? '';
    return trimAddress(address.slice(0, address.length - position.length)) + position;
  }).replace(OWN_TOKEN, HIDDEN);
}

/** Fields that hold a query or a fragment on its own, without the address around it. */
const QUERY_FIELDS: ReadonlySet<string> = new Set(['query_string', 'http.query', 'url.query', 'http.fragment', 'url.fragment']);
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
    if (typeof value === 'string') return trimAddresses(value);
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
    for (const [name, item] of Object.entries(value)) copy[name] = trim(item, name);
    return copy;
  };
  return trim(report, null) as T;
}
