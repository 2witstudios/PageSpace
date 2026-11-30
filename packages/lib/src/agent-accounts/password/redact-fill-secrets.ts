/**
 * `redactFillSecrets` — scrub a filled login out of anything the browser
 * returns to the agent (slice 4; threat model §5: never "DOM read-back after
 * fill"). Pure.
 *
 * Once the browser has typed a password, the page holds it, and a page can
 * show it again: a form that submits by GET puts it in the URL, a page can
 * copy the field into a text node or the title, an error page can echo it.
 * Every agent-visible string the worker releases afterwards — accessibility
 * snapshots, URLs, titles, tab lists — passes through this, over the password
 * as typed, its URL-encoded and form-encoded spellings, and the TOTP codes
 * that were sent. Pixels are not text: a screenshot of a masked password field
 * shows dots, and a page that renders the password as visible text in a
 * screenshot is the residual `redactKnownValues` already names (Λ10).
 *
 * Like `redactKnownValues`, this is a tripwire, not the boundary: the boundary
 * is that the agent never receives the password in the first place.
 */
import { redactKnownValues } from '../redact-known-values';

const lowerHex = (text: string) => text.replace(/%[0-9A-F]{2}/g, (escape) => escape.toLowerCase());

/**
 * Every spelling of a filled value a page could reflect as text: as typed; URI-encoded
 * (`encodeURIComponent`); form-encoded as a browser submits a GET form (`application/x-www-form-urlencoded`,
 * which also escapes `!'()~` and writes a space as `+`); and each escaped form with lower-case hex.
 */
export function fillKnownValues({ password, totpCodes }: { readonly password: string; readonly totpCodes: readonly string[] }): readonly string[] {
  const uri = encodeURIComponent(password);
  const form = new URLSearchParams({ v: password }).toString().slice(2);
  const encoded = [uri, uri.replace(/%20/g, '+'), form, form.replace(/\+/g, '%20')];
  return [...new Set([password, ...encoded, ...encoded.map(lowerHex), ...totpCodes])];
}

/**
 * A text cut at a length bound (a truncated snapshot) may end in the START of a filled value, which no
 * longer matches it whole. The trailing piece that could begin one is dropped.
 */
export function trimTruncatedTail({ text, knownValues }: { readonly text: string; readonly knownValues: readonly string[] }): { readonly text: string; readonly redacted: boolean } {
  let cut = 0;
  for (const value of knownValues) {
    for (let length = Math.min(value.length - 1, text.length); length > cut; length -= 1) {
      if (text.endsWith(value.slice(0, length))) {
        cut = length;
        break;
      }
    }
  }
  return cut === 0 ? { text, redacted: false } : { text: text.slice(0, text.length - cut), redacted: true };
}

type Json = string | number | boolean | null | readonly Json[] | { readonly [key: string]: Json };

function walk(value: unknown, knownValues: readonly string[], skipKeys: readonly string[], hit: { redacted: boolean }): unknown {
  if (typeof value === 'string') {
    const scrubbed = redactKnownValues({ text: value, knownValues });
    if (scrubbed.redacted) hit.redacted = true;
    return scrubbed.text;
  }
  if (Array.isArray(value)) return value.map((item) => walk(item, knownValues, skipKeys, hit));
  if (typeof value === 'object' && value !== null) return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, skipKeys.includes(key) ? item : walk(item, knownValues, skipKeys, hit)]));
  return value;
}

/**
 * The same value with every string scrubbed; `redacted` says whether anything was found. `skipKeys` names
 * fields that are not text (a screenshot's base64 pixels), which a short value could match by chance.
 */
export function redactFillSecrets<T>({ value, knownValues, skipKeys = [] }: { readonly value: T; readonly knownValues: readonly string[]; readonly skipKeys?: readonly string[] }): { readonly value: T; readonly redacted: boolean } {
  if (knownValues.length === 0) return { value, redacted: false };
  const hit = { redacted: false };
  const scrubbed = walk(value as unknown as Json, knownValues, skipKeys, hit) as T;
  return { value: hit.redacted ? scrubbed : value, redacted: hit.redacted };
}
