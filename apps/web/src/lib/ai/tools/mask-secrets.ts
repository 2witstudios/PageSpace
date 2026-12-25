/**
 * Hides secrets in what a tool call's card and title show of its input and
 * result. For the screen only: what is stored and what the model reads do not
 * change, and rows stored long ago are covered.
 *
 * The credential shapes are `scrubCredentialShapes`, the scrub used on what
 * accounts' sites answer. A card also needs what that one cannot see: the
 * NAME of the field a value sits in, header lists, and addresses.
 *
 * Like that scrub, this is a tripwire. A secret with an ordinary name and no
 * known shape is not recognised.
 */
import { scrubCredentialShapes } from '@pagespace/lib/agent-accounts/filter-response';
import { REDACTED_VALUE } from '@pagespace/lib/agent-accounts/redact-known-values';
import { findLiteralSecrets } from '@pagespace/lib/callable-tools/callable-tool-core';

const SECRET_WORDS = new Set(['password', 'passwd', 'passphrase', 'pwd', 'secret', 'secrets', 'credential', 'credentials', 'authorization', 'cookie', 'cookies', 'apikey', 'jwt', 'otp', 'totp', 'signature', 'sig', 'pat']);
/** Two words that only together name a secret: `apiKey`, `X-Access-Key`. */
const KEY_KINDS = new Set(['api', 'access', 'private', 'secret', 'signing', 'encryption', 'auth', 'ssh', 'session', 'license']);

/** `X-Api-Key`, `apiKey` and `API_KEY` all read api, key. */
const wordsOf = (name: string): string[] =>
  name.replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);

/** Whether a field's name says its value is a secret. `tokenCount`, and `maxTokens` with a number in it, count things. */
export function isSecretName(name: string, value?: unknown): boolean {
  const words = wordsOf(name);
  const last = words[words.length - 1];
  return (
    last === 'token' || last === 'auth' || (last === 'tokens' && !/^\d+$/.test(String(value))) || words.join(' ').endsWith('token value') ||
    words.some((word, i) => SECRET_WORDS.has(word) || (word === 'key' && i > 0 && KEY_KINDS.has(words[i - 1])))
  );
}

const URL_RE = /\b[a-z][a-z0-9+.-]{1,20}:\/\/[^\s"'<>`]+/gi;
/** Addresses whose path is itself the credential: Slack, Discord and Telegram. */
const SECRET_PATH_RE = /(hooks\.slack\.com\/(?:services|workflows|triggers)\/|discord(?:app)?\.com\/api\/webhooks\/\d+\/|api\.telegram\.org\/(?:file\/)?bot)[^\s?#"']+/gi;
const PRIVATE_KEY_RE = /-----BEGIN ([A-Z ]*PRIVATE KEY)-----[\s\S]*?(?:-----END \1-----|$)/g;
/** `GITHUB_TOKEN=…`, `--api-key …`, `X-Api-Key: …`. The name is judged by `isSecretName`. */
const ASSIGNMENT_RE = /(?<![\w-])((?:--?)?[A-Za-z][\w-]{1,60})(\\?["']?\s{0,4}[:=]\s{0,4}|(?<=--[\w-]{2,60})\s{1,4})(\\"[^"\\\n]{1,4000}\\"|"(?:[^"\\\n]|\\.){1,4000}"|'[^'\n]{1,4000}'|[^\s"',;&}\])]+)/g;

/** A cookie header holds several values, each a login. */
const COOKIE_HEADER_RE = /\b((?:set-)?cookie\s{0,4}:\s{0,4})[^\n"']+/gi;
/** `curl -u name:password`. */
const USER_FLAG_RE = /(\s(?:-u|--user)[\s=]["']?[^\s:"']{1,200}:)[^\s"']+/g;

/** Long, with digits and letters mixed: more likely a token than a word, wherever the parameter's name points. */
const looksOpaque = (value: string): boolean => value.length >= 32 && /\d/.test(value) && /[a-z]/i.test(value) && !/[\s/.]/.test(value);

function maskUrl(url: string): string {
  // Edited as text, so an address that will not parse is masked too and the rest of it stays as it was.
  const withoutLogin = url.replace(/^([a-z][a-z0-9+.-]*:\/\/)([^/?#]*)@/i, (_match, scheme: string) => `${scheme}${REDACTED_VALUE}@`);
  return withoutLogin.replace(/([?&#;])([^=&#;]+)=([^&#;]+)/g, (match, mark: string, name: string, value: string) =>
    isSecretName(name) || /^(code|key)$/i.test(name) || looksOpaque(value) ? `${mark}${name}=${REDACTED_VALUE}` : match);
}

/** Secrets that show wherever they are: private keys, and logins or tokens in an address. */
const maskPlaces = (text: string): string =>
  text.replace(PRIVATE_KEY_RE, REDACTED_VALUE).replace(URL_RE, maskUrl).replace(SECRET_PATH_RE, (_match, address: string) => `${address}${REDACTED_VALUE}`);

const isMasked = (value: string): boolean => value.includes(REDACTED_VALUE);

/** Free text a person or the model wrote: masks known shapes, and values whose name says they are secret. */
export function maskSecretsInText(text: string): string {
  const headers = maskPlaces(text).replace(COOKIE_HEADER_RE, `$1${REDACTED_VALUE}`).replace(USER_FLAG_RE, `$1${REDACTED_VALUE}`);
  const assigned = headers.replace(ASSIGNMENT_RE, (match, name: string, separator: string, value: string) => {
    if (!isSecretName(name, value) || isMasked(value) || /^(bearer|basic|token)$/i.test(value)) return match;
    const quote = /^\\?["']/.exec(value)?.[0] ?? '';
    return `${name}${separator}${quote}${REDACTED_VALUE}${quote}`;
  });
  return maskKeys(scrubCredentialShapes(assigned).text);
}

/** A line that still holds a key of a known kind is hidden whole. */
const maskKeys = (text: string): string =>
  findLiteralSecrets(text).length === 0 ? text : text.split('\n').map((line) => (findLiteralSecrets(line).length > 0 ? REDACTED_VALUE : line)).join('\n');

/**
 * What a command printed, which is often source code: `token: string` in a diff
 * is no secret, so only lines that hold a real key or a login are touched.
 */
export function maskSecretsInOutput(text: string): string {
  const placed = maskPlaces(text);
  if (findLiteralSecrets(placed).length === 0) return placed;
  return maskKeys(placed.split('\n').map((line) => (findLiteralSecrets(line).length > 0 ? scrubCredentialShapes(line).text : line)).join('\n'));
}

/** Deeper than this is drawn as text anyway; it bounds a hostile nesting. */
const MAX_DEPTH = 12;

/** A value as JSON holds it, with every secret in it masked. `name` is the field it sits in. */
export function maskSecrets(value: unknown, name = '', depth = 0): unknown {
  if (value === null || value === undefined || typeof value === 'boolean') return value;
  if (isSecretName(name, value)) return value === '' ? value : REDACTED_VALUE;
  if (typeof value === 'string') return maskJsonOrText(value, depth);
  if (typeof value !== 'object') return value;
  if (depth >= MAX_DEPTH) return '…';
  if (Array.isArray(value)) {
    // A header as a pair: ['Authorization', '…'].
    if (value.length === 2 && typeof value[0] === 'string' && typeof value[1] === 'string' && isSecretName(value[0])) return [value[0], REDACTED_VALUE];
    return value.map((item) => maskSecrets(item, '', depth + 1));
  }
  const fields = value as Record<string, unknown>;
  // A header as a record: { name: 'Authorization', value: '…' }.
  const label = [fields.name, fields.key, fields.header].find((field): field is string => typeof field === 'string');
  const labelled = label !== undefined && isSecretName(label);
  return Object.fromEntries(Object.entries(fields).map(([key, field]) => [key, maskSecrets(field, labelled && key.toLowerCase() === 'value' ? label : key, depth + 1)]));
}

/** Arguments are often JSON inside a string; its field names count too. */
function maskJsonOrText(text: string, depth: number): string {
  if (/^\s*[[{]/.test(text) && depth < MAX_DEPTH) {
    try {
      const parsed: unknown = JSON.parse(text);
      const masked = maskSecrets(parsed, '', depth + 1);
      return JSON.stringify(parsed) === JSON.stringify(masked) ? text : JSON.stringify(masked);
    } catch {
      // Not JSON after all.
    }
  }
  return maskSecretsInText(text);
}
