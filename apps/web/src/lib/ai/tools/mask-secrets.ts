/**
 * Hides secrets in what a tool call's card and title show of its input and
 * result. For the screen only: what is stored and what the model reads do not
 * change, and rows stored long ago are covered.
 *
 * Three signs give a secret away: its SHAPE (a known key format), its NAME (the
 * field, variable, flag or header it is given to) and its PLACE (the login in
 * an address). The shapes are judged by `scrubCredentialShapes`, the scrub used
 * on what accounts' sites answer. That one errs towards hiding, which is right
 * for a model's input but would eat plain sentences here ("a basic
 * introduction"), so it is only given words that look like a token.
 *
 * Like that scrub, this is a tripwire. A secret with an ordinary name and no
 * known shape is not recognised.
 */
import { scrubCredentialShapes } from '@pagespace/lib/agent-accounts/filter-response';
import { REDACTED_VALUE } from '@pagespace/lib/agent-accounts/redact-known-values';
import { findLiteralSecrets } from '@pagespace/lib/callable-tools/callable-tool-core';

// ── Names ───────────────────────────────────────────────────────────────────

/** A name ending in one of these holds a secret, also run together: `PGPASSWORD`, `authtoken`. */
const SECRET_ENDING_RE = /(password|passwd|passphrase|passcode|secret|token|apikey|credential|authorization)$/;
const SECRET_WORDS = new Set(['pass', 'pwd', 'auth', 'cookie', 'jwt', 'otp', 'totp', 'pin']);
/** Everyday words too. `Secret: a story` is a sentence, so before a colon these need a value that looks like a token. */
const EVERYDAY_WORDS = new Set(['pass', 'auth', 'cookie', 'pin', 'secret', 'token', 'credential', 'authorization']);
/** `apiKey`, `X-Access-Key`: the word before "key" that makes it a secret one. */
const KEY_KINDS = new Set(['api', 'access', 'private', 'secret', 'signing', 'encryption', 'auth', 'ssh', 'session', 'license', 'master', 'role', 'service', 'account', 'storage', 'webhook', 'deploy', 'client', 'stripe', 'openai', 'anthropic', 'github', 'google', 'aws', 'azure']);
/** In an environment variable any `*_KEY` is one, except these. */
const PLAIN_KEYS = new Set(['primary', 'foreign', 'public', 'publishable', 'sort', 'cache', 'partition', 'unique', 'composite', 'idempotency', 'object', 'group', 'hot', 'shortcut']);
/** Words after the name proper: `passwordHash`, `token_value`. */
const NAME_TAILS = new Set(['value', 'raw', 'plain', 'text', 'string', 'hash', 'base64', 'b64']);

/** `X-Api-Key`, `apiKeys` and `API_KEY2` all read api, key. */
function wordsOf(name: string): string[] {
  const words = name.replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase().split(/[^a-z0-9]+/).map((word) => word.replace(/(?<=[a-z])\d+$/, '')).filter(Boolean);
  while (words.length > 1 && NAME_TAILS.has(words[words.length - 1])) words.pop();
  return words;
}

const singular = (word: string): string => (/(password|secret|token|key|credential|cookie)s$/.test(word) ? word.slice(0, -1) : word);

/** Whether a field, variable, flag or header with this name holds a secret. Its last word decides: `passwordResetUrl` is an address. */
export function isSecretName(name: string): boolean {
  const words = wordsOf(name);
  const last = singular(words[words.length - 1] ?? '');
  const before = words[words.length - 2] ?? '';
  if (before === 'design') return false;
  if (SECRET_WORDS.has(last) || SECRET_ENDING_RE.test(last)) return true;
  if (last !== 'key' || before === '' || PLAIN_KEYS.has(before)) return false;
  return KEY_KINDS.has(before) || /^[A-Z][A-Z0-9]*(_[A-Z0-9]+)+$/.test(name);
}

const isEverydayName = (name: string): boolean => {
  const words = wordsOf(name);
  return words.length === 1 && EVERYDAY_WORDS.has(singular(words[0]));
};

/** `maxTokens: 4000`, `passed: { pass: 3 }`: a number under one of these counts something. */
const isCount = (name: string, value: string | number): boolean => /^\d+$/.test(String(value)) && /(tokens|pass|secrets|credentials|cookies|keys)$/i.test(name);

// ── Shapes ──────────────────────────────────────────────────────────────────

/** Six or more characters with letters and digits mixed, or with the punctuation of a password. No plain word is one. */
const looksLikeToken = (value: string): boolean =>
  value.length >= 6 && /[a-z]/i.test(value) && (/\d/.test(value) || /[^\w\s.,:;!?'"()[\]{}<>/-]/.test(value) || /[!?]./.test(value));

/** Formats `scrubCredentialShapes` does not list. PageSpace's own come first. */
const MORE_KEYS_RE = /(?<![A-Za-z0-9])(?:mcp_|ps_(?:[a-z]+_)?|glpat-|gldt-|npm_|hf_|xapp-|ya29\.|GOCSPX-|whsec_|shp(?:at|ca|pa|ss)_|dop_v1_|SG\.|ASIA|sk_(?:test|live)_|rk_(?:test|live)_|sntrys_|pypi-)(?=[\w.-]*\d)[\w.-]{12,}/g;
const TOKEN_RUN_RE = /[\w.~+/=-]{12,}/g;
const SCHEME_RE = /\b(bearer|basic|token)(\s+)([\w.~+/=-]{8,})/gi;

const maskShapes = (text: string): string =>
  text
    .replace(MORE_KEYS_RE, REDACTED_VALUE)
    .replace(SCHEME_RE, (match, scheme: string, space: string, value: string) => (looksLikeToken(value) ? `${scheme}${space}${REDACTED_VALUE}` : match))
    .replace(TOKEN_RUN_RE, (run) => {
      if (!/\d/.test(run) && !run.includes('eyJ')) return run;
      const scrubbed = scrubCredentialShapes(run).text;
      return findLiteralSecrets(scrubbed).length > 0 ? REDACTED_VALUE : scrubbed;
    });

// ── Places ──────────────────────────────────────────────────────────────────

const URL_RE = /\b[a-z][a-z0-9+.-]{1,20}:\/\/[^\s"'<>`]+/gi;
/** Addresses whose path is itself the credential: Slack, Discord and Telegram. */
const SECRET_PATH_RE = /(hooks\.slack\.com\/(?:services|workflows|triggers)\/|discord(?:app)?\.com\/api\/webhooks\/\d+\/|api\.telegram\.org\/(?:file\/)?bot)[^\s?#"']+/gi;
/** `name:password@` at the start of an address. Digits and a slash after the colon are a port: `host:4873/@scope`. */
const URL_LOGIN_RE = /^([a-z][a-z0-9+.-]*:\/\/)([^\s/?#@:]*:(?!\d+\/)[^\s@]*|[^\s/?#@]*)@/i;
/**
 * A private key: from its BEGIN line, the lines after it that are nothing but
 * key material, in a diff or inside a JSON string too. Source code that only
 * mentions the header keeps what follows.
 */
const PRIVATE_KEY_RE = /-----BEGIN [A-Z ]{0,30}PRIVATE KEY(?: BLOCK)?-----(?: [A-Za-z0-9+/=]{16,}(?= |$)|(?:\r?\n|\\r\\n|\\n)[+\- >|]{0,4}(?:(?:Proc-Type|DEK-Info|Version|Comment):[^\n\\]{0,200}|[A-Za-z0-9+/=]*)(?=\r?\n|\\[rn]|["'` ]|-----|$))*(?:(?:\r?\n|\\n| )?[+\- >|]{0,4}-----END [A-Z ]{0,30}PRIVATE KEY(?: BLOCK)?-----)?/g;

const isIdentifier = (value: string): boolean => /^[0-9a-f-]+$/i.test(value);
/** Long, with digits and letters mixed: more likely a token than a word, wherever the parameter's name points. */
const looksOpaque = (value: string): boolean => value.length >= 32 && looksLikeToken(value) && !isIdentifier(value) && !/[\s/.]/.test(value);

function maskUrl(url: string): string {
  // Edited as text, so an address that will not parse is masked too and the rest of it stays as it was.
  const withoutLogin = url.replace(URL_LOGIN_RE, (match, scheme: string, login: string) =>
    login.includes(':') || looksLikeToken(login) ? `${scheme}${REDACTED_VALUE}@` : match);
  return withoutLogin.replace(/([?&#;])([^=&#;?]+)=([^&#;]+)/g, (match, mark: string, name: string, value: string) => {
    const secret = isSecretName(name) || /(^|[-_])(sig|signature)$/i.test(name) || (/^(code|key)$/i.test(name) && looksLikeToken(value)) || looksOpaque(value);
    return secret && !isCount(name, value) ? `${mark}${name}=${REDACTED_VALUE}` : match;
  });
}

/** Secrets that show wherever they are: private keys, known formats, and logins or tokens in an address. */
const maskAnywhere = (text: string): string =>
  maskShapes(text.replace(PRIVATE_KEY_RE, REDACTED_VALUE).replace(URL_RE, maskUrl).replace(SECRET_PATH_RE, `$1${REDACTED_VALUE}`));

// ── Text: assignments, flags and headers ────────────────────────────────────

/** A name and what joins it to its value: `X=`, `"x": `, `--x `, `API key: `. */
const NAMED_RE = /(?<![\w.-])((?:api|access|secret|private|auth|client) (?:key|token|secret)|-{0,2}[A-Za-z_][\w.-]{0,80})(?:(\\?["']?)(\s{0,4}(?:=>|:=|[:=])\s{0,4})|(\s{1,4}))/gi;
const HEADER_NAME_RE = /^((proxy-)?authorization|(set-)?cookie)$/i;
const AUTH_SCHEME_RE = /^(bearer|basic|digest|token|apikey|api-key|negotiate|aws4-[\w-]+|hmac|signature)\b/i;
/** `$TOKEN`, `${{ secrets.X }}`: where the secret is, not what it is. */
const REFERENCE_RE = /^["']?\$(\w+|\{[^}]*\}|\{\{[^}]*\}\})["']?$/;

/**
 * Where a value that starts at `from` ends. `open` is the quote the whole
 * assignment stands in, so `-d "password=x" -H …` stops at the quote.
 */
function endOfValue(text: string, from: number, open: string, wholeWord: boolean): number {
  const escaped = text.startsWith('\\"', from) || text.startsWith("\\'", from);
  if (escaped) {
    const close = text.indexOf(text.slice(from, from + 2), from + 2);
    return close === -1 ? endOfLine(text, from) : close + 2;
  }
  let i = from;
  while (i < text.length) {
    const char = text[i];
    if (char === open || /\s/.test(char)) return i;
    if (char === '"' || char === "'" || char === '`') {
      const close = endOfQuote(text, i);
      i = close === -1 ? endOfLine(text, i) : close + 1;
      if (!wholeWord) return i;
    } else if (!wholeWord && /[,}\]]/.test(char)) {
      return i;
    } else {
      i += char === '\\' ? 2 : 1;
    }
  }
  return Math.min(i, text.length);
}

const endOfLine = (text: string, from: number): number => {
  const end = text.indexOf('\n', from);
  return end === -1 ? text.length : end;
};

function endOfQuote(text: string, from: number): number {
  const quote = text[from];
  for (let i = from + 1; i < text.length && text[i] !== '\n'; i++) {
    if (text[i] === '\\') i += 1;
    else if (text[i] === quote) return i;
  }
  return -1;
}

/** Follows which quote the text stands in. An apostrophe inside a word opens nothing. Resets at each line. */
function quoteTracker(text: string): (index: number) => string {
  let at = 0;
  let open = '';
  return (index) => {
    for (; at < index; at++) {
      const char = text[at];
      if (char === '\n') open = '';
      else if (char === '\\') at += 1;
      else if (open !== '') { if (char === open) open = ''; }
      else if (char === '"' || (char === "'" && !/[\w]/.test(text[at - 1] ?? ' '))) open = char;
    }
    return open;
  };
}

/** A YAML block value (`password: |`) is the more indented lines below it. */
function endOfBlock(text: string, from: number, lineStart: number): number {
  const indent = /^[ \t]*/.exec(text.slice(lineStart, from))?.[0].length ?? 0;
  let end = endOfLine(text, from);
  while (end < text.length) {
    const next = endOfLine(text, end + 1);
    const line = text.slice(end + 1, next);
    if (line.trim() !== '' && (/^[ \t]*/.exec(line)?.[0].length ?? 0) <= indent) break;
    end = next;
  }
  return end;
}

/** Whether what follows `Password:` reads as a value and not as the rest of a sentence. */
const isValueNotProse = (name: string, value: string, endsLine: boolean): boolean =>
  /^["'\\]/.test(value) || looksLikeToken(value) || (endsLine && !isEverydayName(name));

/** Longest header value looked at to tell a header from a sentence. */
const HEADER_PEEK_CHARS = 2_000;

function maskNamed(text: string): string {
  const openQuoteAt = quoteTracker(text);
  // Remembered, so a long line full of names is not searched to its end for each.
  let lineEnd = -1;
  const lineEndAt = (index: number): number => {
    if (index > lineEnd) lineEnd = endOfLine(text, index);
    return lineEnd;
  };
  const isLastOnLine = (index: number): boolean => /^[ \t]{0,40}(\n|$)/.test(text.slice(index, index + 41));
  let out = '';
  let done = 0;
  NAMED_RE.lastIndex = 0;
  for (let match = NAMED_RE.exec(text); match !== null; match = NAMED_RE.exec(text)) {
    const [whole, name, nameQuote = '', separator = '', gap = ''] = match;
    const from = match.index + whole.length;
    // The next search starts right after this name: its value may itself be `name=value`.
    NAMED_RE.lastIndex = match.index + name.length;
    if (match.index < done || !isSecretName(name)) continue;
    // `--token x`: only a flag is followed by its value after a mere space.
    if (separator === '' && !(gap !== '' && name.startsWith('--') && text[from] !== '-')) continue;

    const open = openQuoteAt(match.index);
    const start = text[from];
    let end: number;
    if (start === undefined) break;
    if (separator !== '' && HEADER_NAME_RE.test(name) && nameQuote === '' && !/["'`]/.test(start)) {
      const line = lineEndAt(from);
      const value = text.slice(from, Math.min(line, from + HEADER_PEEK_CHARS)).trim();
      const isHeader = /cookie/i.test(name) ? value.includes('=') : AUTH_SCHEME_RE.test(value) || !/\s/.test(value);
      if (!isHeader && !value.split(/\s+/).some(looksLikeToken)) continue;
      const close = open === '' ? -1 : endOfQuoteFrom(text, from, open);
      end = close === -1 ? line : close;
    } else if (separator.includes(':') && /^[|>][+-]?[ \t]*(\n|$)/.test(text.slice(from, from + 40))) {
      const lineStart = text.lastIndexOf('\n', match.index) + 1;
      end = endOfBlock(text, from, lineStart);
    } else {
      end = endOfValue(text, from, nameQuote === '' ? open : '', nameQuote === '' && !separator.includes(':'));
    }
    const value = text.slice(from, end);
    // A parameter `maskUrl` has already hidden: what follows it is the rest of the address.
    if (/[?&#;]/.test(text[match.index - 1] ?? '') && value.startsWith(REDACTED_VALUE)) continue;
    if (value.trim() === '' || REFERENCE_RE.test(value) || isCount(name, value.replace(/[,;.]$/, ''))) continue;
    if (value.replace(/^\\?["'`]|\\?["'`]$/g, '') === REDACTED_VALUE) {
      out += text.slice(done, end);
      done = end;
      continue;
    }
    if (separator.includes(':') && nameQuote === '' && !HEADER_NAME_RE.test(name) && !value.includes('\n') && !isValueNotProse(name, value, text[end] === open || isLastOnLine(end))) continue;

    const quote = /^\\?["'`]/.exec(value)?.[0] ?? '';
    const closes = quote !== '' && value.length >= 2 * quote.length && value.endsWith(quote);
    out += `${text.slice(done, from)}${closes ? `${quote}${REDACTED_VALUE}${quote}` : REDACTED_VALUE}`;
    done = end;
    NAMED_RE.lastIndex = end;
  }
  return out + text.slice(done);
}

/** The quote that closes `open`, on the same line. */
function endOfQuoteFrom(text: string, from: number, open: string): number {
  for (let i = from; i < text.length && text[i] !== '\n'; i++) {
    if (text[i] === '\\') i += 1;
    else if (text[i] === open) return i;
  }
  return -1;
}

const WORD = `"(?:[^"\\\\\\n]|\\\\.){1,400}"|'[^'\\n]{1,400}'|[^\\s"']{1,400}`;
/** Commands that take a password in a flag whose name does not say so. */
const COMMAND_FLAGS: readonly RegExp[] = [
  new RegExp(`(\\bsshpass\\s+-p\\s{0,4})(${WORD})`, 'g'),
  new RegExp(`(\\b(?:mysql\\w{0,12}|mariadb[\\w-]{0,12})\\b[^\\n|;&]{0,300}?\\s-p)(${WORD})`, 'g'),
  new RegExp(`(\\b(?:docker|podman|helm|oc|az|nerdctl)\\b[^\\n|;&]{0,200}?\\blogin\\b[^\\n|;&]{0,300}?\\s-p\\s{1,4})(${WORD})`, 'g'),
  new RegExp(`(\\bredis-cli\\b[^\\n|;&]{0,300}?\\s-a\\s{1,4})(${WORD})`, 'g'),
  // curl -u name:password, alone or at the end of a bundle such as -su
  /(\b(?:curl|wget|https?)\b[^\n|;]{0,400}?\s(?:-[A-Za-z]{0,8}u|--user|--proxy-user)[\s=]{0,4}["']?[^\s:"']{1,200}:)([^\s"']+)/g,
];
/** `aws configure set aws_secret_access_key x`, `npm config set //registry/:_authToken x` */
const SET_RE = /(\bset\s{1,4}([^\s=]{1,200})\s{1,4})([^\s]{1,2000})/g;

/** Free text a person or the model wrote. Ordinary sentences stay as they are. */
export function maskSecretsInText(text: string): string {
  let out = maskAnywhere(text);
  for (const flag of COMMAND_FLAGS) out = out.replace(flag, `$1${REDACTED_VALUE}`);
  out = out.replace(SET_RE, (match, before: string, name: string) => {
    const last = name.split(/[:/.]/).pop() ?? '';
    return isSecretName(last) && !isEverydayName(last) ? `${before}${REDACTED_VALUE}` : match;
  });
  return maskNamed(out);
}

/** `DB_PASSWORD=…` alone on a line, also as an added or removed line of a diff. */
const ENV_LINE_RE = /^([+\- ]?\s{0,40}(?:export\s{1,4})?)([A-Z][A-Z0-9_]{2,80})(\s{0,4}=\s{0,4})(\S.*)$/gm;

/**
 * What a command printed, which is often source code: `token: string` in a diff
 * is no secret. Known formats, logins in addresses and environment files are.
 */
export function maskSecretsInOutput(text: string): string {
  return maskAnywhere(text).replace(ENV_LINE_RE, (match, lead: string, name: string, separator: string, value: string) =>
    isSecretName(name) && !isCount(name, value) && !REFERENCE_RE.test(value) ? `${lead}${name}${separator}${REDACTED_VALUE}` : match);
}

// ── Values ──────────────────────────────────────────────────────────────────

/** Deeper than this is not drawn; it bounds a hostile nesting. */
const MAX_DEPTH = 12;
const LABEL_FIELDS = new Set(['name', 'key', 'header', 'field', 'id', 'label', 'variable']);
const VALUE_FIELDS = new Set(['value', 'val', 'content', 'data']);

type MaskText = (text: string) => string;

/**
 * A value as JSON holds it, with every secret in it masked. `name` is the field
 * it sits in. `maskText` judges the text inside: prose by default.
 */
export function maskSecrets(value: unknown, name = '', maskText: MaskText = maskSecretsInText): unknown {
  return maskValue(value, isSecretName(name), name, maskText, 0);
}

function maskValue(value: unknown, secret: boolean, name: string, maskText: MaskText, depth: number): unknown {
  if (value === null || value === undefined || typeof value === 'boolean') return value;
  if (typeof value === 'number') return secret && !isCount(name, value) ? REDACTED_VALUE : value;
  if (typeof value === 'string') {
    if (secret) return value === '' || isCount(name, value) ? value : REDACTED_VALUE;
    return maskJsonOrText(value, maskText, depth);
  }
  if (typeof value !== 'object') return value;
  if (depth >= MAX_DEPTH) return '…';
  if (Array.isArray(value)) return maskList(value, secret, name, maskText, depth);

  const entries = Object.entries(value);
  // A header or variable as a record: { name: 'Authorization', value: '…' }.
  const label = entries.find(([key, field]) => LABEL_FIELDS.has(key.toLowerCase()) && typeof field === 'string' && isSecretName(field));
  // Under a secret name every text is hidden, but `tokens: { input: 12 }` still counts.
  return Object.fromEntries(entries.map(([key, field]) => {
    const hidden = secret || isSecretName(key) || (label !== undefined && VALUE_FIELDS.has(key.toLowerCase()));
    return [maskAnywhere(key), maskValue(field, hidden, isSecretName(key) || !secret ? key : name, maskText, depth + 1)];
  }));
}

/** A list, which may be a command's arguments: `['deploy', '--api-key', '…']`. */
function maskList(list: readonly unknown[], secret: boolean, name: string, maskText: MaskText, depth: number): unknown[] {
  return list.map((item, i) => {
    const before = list[i - 1];
    if (typeof item === 'string' && typeof before === 'string') {
      const isPair = i === 1 && list.length === 2 && isSecretName(before);
      const isFlagValue = /^--?[A-Za-z]/.test(before) && !item.startsWith('-') && isSecretName(before);
      if (isPair || isFlagValue) return REDACTED_VALUE;
      if (/^(-[A-Za-z]{0,8}u|--user|--proxy-user)$/.test(before) && item.includes(':') && !/^\d+:\d+$/.test(item)) return `${item.slice(0, item.indexOf(':') + 1)}${REDACTED_VALUE}`;
      if (before === '-p' && (list[0] === 'sshpass' || list.includes('login'))) return REDACTED_VALUE;
    }
    return maskValue(item, secret, name, maskText, depth + 1);
  });
}

/** Arguments are often JSON inside a string; its field names count too. */
function maskJsonOrText(text: string, maskText: MaskText, depth: number): string {
  if (/^\s*[[{]/.test(text) && depth < MAX_DEPTH) {
    try {
      const parsed: unknown = JSON.parse(text);
      const masked = maskValue(parsed, false, '', maskText, depth + 1);
      return JSON.stringify(parsed) === JSON.stringify(masked) ? text : JSON.stringify(masked);
    } catch {
      // Not JSON after all.
    }
  }
  return maskText(text);
}
