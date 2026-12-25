/**
 * Hides secrets in what a tool call's card and title show of its input and
 * result. For the screen only: what is stored and what the model reads do not
 * change, and rows stored long ago are covered.
 *
 * Three signs give a secret away: its NAME (the field, variable, flag or header
 * it is given to), its FORMAT (`security/secret-formats`, the list the file
 * cards use too) and its PLACE (the login in an address). A name counts only
 * where a value is given to it, so ordinary sentences stay as they are.
 *
 * This is a tripwire. A secret with an ordinary name and no known format is
 * not recognised.
 */
import { REDACTED_VALUE } from '@pagespace/lib/agent-accounts/redact-known-values';
import { replaceKnownTokens } from '@pagespace/lib/security/secret-formats';

// ── Names ───────────────────────────────────────────────────────────────────

/** A name with one of these as a whole part of it holds a secret: `DB_PASS`, `apiKey`, `X-Auth-Token`, `sentryDsn`. */
const SECRET_PARTS = new Set(['pass', 'password', 'passwd', 'passphrase', 'passcode', 'pwd', 'secret', 'token', 'key', 'credential', 'auth', 'authorization', 'cookie', 'dsn', 'apikey', 'jwt', 'otp', 'totp', 'pin']);
/** The same run together: `PGPASSWORD`, `authtoken`. */
const SECRET_ENDING_RE = /(password|passwd|passphrase|secret|token|apikey|credential|authorization)$/;
/** Parts that are everyday words. `Secret: a story` is a sentence, so alone before a colon these need a value that looks like a token. */
const EVERYDAY_WORDS = new Set(['pass', 'auth', 'cookie', 'pin', 'secret', 'token', 'key', 'credential', 'authorization']);

/** `X-Api-Key`, `apiKeys` and `API_KEY2` all read api, key. */
const partsOf = (name: string): string[] =>
  name.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/([A-Z])([A-Z][a-z])/g, '$1 $2').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean)
    .map((part) => part.replace(/(?<=[a-z])\d+$/, '').replace(/(?<=password|secret|token|key|credential|cookie|passphrase|pin)s$/, ''));

const isSecretPart = (part: string): boolean => SECRET_PARTS.has(part) || SECRET_ENDING_RE.test(part);

/** Whether a field, variable, flag or header with this name holds a secret. */
export const isSecretName = (name: string): boolean => partsOf(name).some(isSecretPart);

const isEverydayName = (name: string): boolean => {
  const parts = partsOf(name);
  return parts.length === 1 && EVERYDAY_WORDS.has(parts[0]);
};

/** Parts that say a number measures or counts something. */
const COUNT_PARTS = new Set(['count', 'counts', 'limit', 'length', 'size', 'max', 'min', 'total', 'used', 'remaining', 'budget', 'ttl', 'timeout', 'ms', 'seconds', 'minutes', 'hours', 'days', 'age', 'expiry', 'expires', 'index', 'version', 'per']);

/** `maxTokens: 4000`, `tokenCount: 7`, `{ pass: 3 }`: a number counts something. `DB_PASS=12345678` and `pin: 1234` do not. */
function isCount(name: string, value: string | number): boolean {
  const digits = String(value);
  if (!/^\d+$/.test(digits)) return false;
  return /(tokens|secrets|credentials|cookies|keys)$/i.test(name) || (/^pass$/i.test(name) && digits.length <= 4) || partsOf(name).some((part) => COUNT_PARTS.has(part));
}

/** `Password: required`: says something about the secret, and is not it. */
const STATE_RE = /^["']?(yes|no|none|null|nil|undefined|true|false|required|optional|missing|empty|unset|hidden|changed|unchanged|invalid|incorrect|wrong|expired|unknown|disabled|enabled)["']?[.,;!]?$/i;

// ── Formats ──────────────────────────────────────────────────────────────────

/** `OAuth2`, `sha256`: technical words that end in a digit. */
const TECH_WORD_RE = /^(o?auth|sha|md|utf|base|ipv|http|saml|es|rs|hs|fido|web)-?\d+[.,;:]?$/i;
/** `summer-sale-2024`, `utm_spring_v2`: words and small numbers joined up. */
const isJoinedWords = (value: string): boolean => {
  const parts = value.split(/[-_+.]|%20/);
  return parts.length > 1 && parts.every((part) => /^([A-Za-z]?[a-z]*|[A-Z]+|\d{1,4}|v\d{1,3})$/.test(part));
};
/** `QwErTyUiOpAsDfGh`: letters only, but the case changes far more often than in `someLongName`. */
const isMixedCase = (value: string): boolean =>
  value.length >= 16 && /^[A-Za-z]+$/.test(value) && (value.match(/[a-z][A-Z]/g)?.length ?? 0) >= value.length / 5;

/** Six or more characters with letters and digits mixed, or with the punctuation of a password. No plain word is one. */
const looksLikeToken = (value: string): boolean =>
  value.length >= 6 && /[a-z]/i.test(value) && !TECH_WORD_RE.test(value) &&
  (/\d/.test(value) || /[^\w\s.,:;!?'"()[\]{}<>/-]/.test(value) || /[!?]./.test(value) || isMixedCase(value));

const SCHEME_RE = /\b(bearer|basic|token)(\s+)([\w.~+/=-]{8,})/gi;
/** `Basic e2e-tests` is a phrase: what follows Basic is base64, which has no hyphen. */
const isSchemeValue = (scheme: string, value: string): boolean => looksLikeToken(value) && !(/^basic$/i.test(scheme) && /[-_]/.test(value));

const maskFormats = (text: string): string =>
  replaceKnownTokens(text, REDACTED_VALUE).replace(SCHEME_RE, (match, scheme: string, space: string, value: string) => (isSchemeValue(scheme, value) ? `${scheme}${space}${REDACTED_VALUE}` : match));

// ── Places ──────────────────────────────────────────────────────────────────

const URL_RE = /\b[a-z][a-z0-9+.-]{1,20}:\/\/[^\s"'<>`]+/gi;
/** Addresses whose path is itself the credential: Slack, Discord and Telegram. */
const SECRET_PATH_RE = /(hooks\.slack\.com\/(?:services|workflows|triggers)\/|discord(?:app)?\.com\/api\/(?:v\d{1,3}\/)?webhooks\/\d+\/|api\.telegram\.org\/(?:file\/)?bot)[^\s?#"']+/gi;

/**
 * Where the login of an address ends: the index of its last `@`, or -1. The
 * password may itself hold `@`, `/` and `?`. Not a login: `host:4873/@scope/pkg`
 * and `localhost:4873/pkg@1.2.0`, where a port follows the colon.
 */
function endOfLogin(address: string): number {
  const authority = /^[^/?#]*/.exec(address)?.[0] ?? '';
  if (authority.startsWith('[')) return -1;
  const at = authority.lastIndexOf('@');
  const [host, port] = authority.slice(at + 1).split(/:(.*)/s);
  if (port !== undefined && !/^\d{0,5}$/.test(port)) return address.lastIndexOf('@');
  const mayBeName = !host.includes('.') && host !== 'localhost' && (port !== undefined || authority.slice(0, Math.max(at, 0)).includes(':'));
  if (!mayBeName) return at;
  const path = /^[^?#]*/.exec(address)?.[0] ?? '';
  const last = path.lastIndexOf('@');
  return last > at && path[last - 1] !== '/' && !/\d/.test(path[last + 1] ?? '') ? last : at;
}

const KEY_HEADER_RE = /-----BEGIN [A-Z ]{0,30}PRIVATE KEY(?: BLOCK)?-----/g;
/** What may stand between two lines of a key: indentation, diff and quote marks, `" +` joins, line breaks as such or as `\n`. */
const KEY_GLUE_RE = /(?:[ \t"'`+>|,]|-(?!----)|\\[rnt]|\\(?=\r?\n)|\r?\n)+/y;
const KEY_LINE_RE = /(?:(?:Proc-Type|DEK-Info|Version|Comment|Hash|Charset):[^\n\\]{0,200}|[A-Za-z0-9+/=]+)(?=["'`]|[ \t,+]{0,40}(?:\r?\n|\\[rn]|-----|$))/y;
/** A key with its line breaks lost: long runs with a space between. */
const KEY_RUN_RE = /[A-Za-z0-9+/=]{16,}(?= |$)/y;
const KEY_FOOTER_RE = /-?-----END [A-Z ]{0,30}PRIVATE KEY(?: BLOCK)?-----/y;

const matchAt = (pattern: RegExp, text: string, index: number): string => {
  pattern.lastIndex = index;
  return pattern.exec(text)?.[0] ?? '';
};

/**
 * A private key: from its BEGIN line, the lines after it that are nothing but
 * key material, however they are indented, quoted or joined. Source code that
 * only mentions the header keeps what follows.
 */
function maskPrivateKeys(text: string): string {
  let out = '';
  let done = 0;
  KEY_HEADER_RE.lastIndex = 0;
  for (let header = KEY_HEADER_RE.exec(text); header !== null; header = KEY_HEADER_RE.exec(text)) {
    let end = header.index + header[0].length;
    for (;;) {
      const glue = matchAt(KEY_GLUE_RE, text, end);
      const from = end + glue.length;
      const footer = matchAt(KEY_FOOTER_RE, text, from);
      if (footer !== '') { end = from + footer.length; break; }
      const line = glue === '' ? '' : matchAt(/\n|\\[rn]/.test(glue) ? KEY_LINE_RE : KEY_RUN_RE, text, from);
      if (line === '') break;
      end = from + line.length;
    }
    out += text.slice(done, header.index) + REDACTED_VALUE;
    done = end;
    KEY_HEADER_RE.lastIndex = end;
  }
  return out + text.slice(done);
}

const isIdentifier = (value: string): boolean => /^[0-9a-f-]+$/i.test(value);
/** Long, with digits and letters mixed: more likely a token than a word, wherever the parameter's name points. */
const looksOpaque = (value: string): boolean => value.length >= 32 && looksLikeToken(value) && !isIdentifier(value) && !isJoinedWords(value) && !/[\s/.]/.test(value);

function maskUrl(url: string): string {
  // Edited as text, so an address that will not parse is masked too and the rest of it stays as it was.
  const start = url.indexOf('://') + 3;
  const address = url.slice(start);
  const at = endOfLogin(address);
  const login = address.slice(0, Math.max(at, 0));
  const withoutLogin = login.includes(':') || looksLikeToken(login) ? `${url.slice(0, start)}${REDACTED_VALUE}${address.slice(at)}` : url;
  return withoutLogin.replace(/([?&#;])([^=&#;?]+)=([^&#;]+)/g, (match, mark: string, name: string, value: string) => {
    const secret = isSecretName(name) || /(^|[-_])(sig|signature)$/i.test(name) || (/^code$/i.test(name) && looksLikeToken(value)) || looksOpaque(value);
    return secret && !isCount(name, value) ? `${mark}${name}=${REDACTED_VALUE}` : match;
  });
}

/** Secrets that show wherever they are: private keys, known formats, and logins or tokens in an address. */
const maskAnywhere = (text: string): string =>
  maskFormats(maskPrivateKeys(text).replace(URL_RE, maskUrl).replace(SECRET_PATH_RE, `$1${REDACTED_VALUE}`));

// ── Text: assignments, flags and headers ────────────────────────────────────

/** A name and what joins it to its value: `X=`, `"x": `, `--x `, `API key: `. */
const NAMED_RE = /(?<![\w.-])((?:api|access|secret|private|auth|client) (?:key|token|secret)|-{0,2}[A-Za-z_][\w.-]{0,80})(?:(\\?["']?)([ \t]{0,60}(?:=>|:=|[:=])[ \t]{0,60}(?:\r?\n[ \t]{0,60})?)|((?:\s|\\\r?\n){1,60}))/gi;
const HEADER_NAME_RE = /^((proxy-)?authorization|(set-)?cookie)$/i;
/** A scheme with its one credential, or with `name=value` pairs. `basic checks only` is a phrase. */
const AUTH_SCHEME_RE = /^(bearer|basic|digest|token|apikey|api-key|negotiate|aws4-[\w-]+|hmac|signature)\s+(\S+$|[^\n]{0,200}=)/i;
/** `X-Api-Key abc123`: a header name with only a space before its value. */
const X_HEADER_RE = /^x-[\w-]*(key|token|secret)$/i;
/**
 * `$TOKEN`, `${TOKEN}`, `${{ secrets.X }}`, `process.env.TOKEN`: where the secret
 * is, not what it is. Single quotes make `$x` a plain text, `$ecret99` is no
 * variable name, and `${TOKEN:-abc}` holds a value.
 */
const REFERENCE_RE = /^(?:"?\$(?:[A-Z_][A-Z0-9_]*|[a-z_]+(?:[A-Z][a-z]+)*|\d|\{[A-Za-z_]\w*\}|\{\{[^}'"]*\}\})"?|(?:process\.env|import\.meta\.env|os\.environ|os\.getenv)[.[(].*)[,;]?$/;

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
  /^["'\\]/.test(value) || looksLikeToken(value) || (endsLine && !isEverydayName(name) && !STATE_RE.test(value));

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
    if (separator === '' && !(gap !== '' && text[from] !== '-' && (name.startsWith('--') || X_HEADER_RE.test(name)))) continue;

    const open = openQuoteAt(match.index);
    const start = text[from];
    let end: number;
    if (start === undefined) break;
    if (separator !== '' && HEADER_NAME_RE.test(name) && nameQuote === '' && !/["'`]/.test(start)) {
      const close = open === '' ? -1 : endOfQuoteFrom(text, from, open);
      end = close === -1 ? lineEndAt(from) : close;
      const value = text.slice(from, Math.min(end, from + HEADER_PEEK_CHARS)).trim();
      const isHeader = /cookie/i.test(name) ? value.includes('=') : AUTH_SCHEME_RE.test(value) || !/\s/.test(value);
      if (!isHeader && !value.split(/\s+/).some(looksLikeToken)) continue;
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
    if (separator.includes(':') && nameQuote === '' && !HEADER_NAME_RE.test(name) && !value.includes('\n') && !isValueNotProse(name, value, !separator.includes('\n') && (text[end] === open || isLastOnLine(end)))) continue;
    if (separator === '' && !name.startsWith('--') && !looksLikeToken(value)) continue;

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

/** Commands that take a password in a flag whose name does not say so. */
const COMMAND_RE = /(?<![\w.-])(?:curl|wget|https?(?=\s)|mysql\w{0,12}|mariadb[\w-]{0,12}|sshpass|docker|podman|nerdctl|helm|oc|az|redis-cli)(?![\w.-])/g;
const COMMAND_WORD_RE = /^(?:\S{0,200}\/)?(curl|wget|https?|mysql|mariadb|sshpass|docker|podman|nerdctl|helm|oc|az|redis-cli)(?:[\w-]{0,12})$/;
const REGISTRIES = ['docker', 'podman', 'nerdctl', 'helm', 'oc', 'az'];

/** Reads a command word by word. Answers from which character on a word is a password, or -1. */
function commandReader(): (word: string) => number {
  const seen = new Set<string>();
  let before = '';
  const saw = (...names: string[]): boolean => names.some((name) => seen.has(name));
  return (word) => {
    const flag = before;
    before = word;
    if (saw('curl', 'wget', 'http', 'https')) {
      const login = /^(-[A-Za-z]{0,8}[uU]|--user|--proxy-user)$/.test(flag) || (flag === '-a' && saw('http', 'https')) ? 0
        : /^(?:--(?:proxy-)?user=|-[a-z]{0,3}[uU](?=[^:]+:))/.exec(word)?.[0].length ?? -1;
      const colon = login === -1 ? -1 : word.indexOf(':', login);
      if (colon !== -1) return colon + 1;
    }
    const takesP = saw('sshpass') || (saw('login') && saw(...REGISTRIES));
    if ((flag === '-p' && takesP) || (flag === '-a' && saw('redis-cli'))) return 0;
    if (/^-p./.test(word) && (takesP || saw('mysql', 'mariadb'))) return 2;
    const command = word === 'login' ? word : COMMAND_WORD_RE.exec(word)?.[1];
    if (command !== undefined) seen.add(command);
    return -1;
  };
}

/** Commands inside a quoted argument are read too, this deep: `ssh host "mysql -p…"`. */
const MAX_COMMAND_DEPTH = 3;

/** Where a shell word that starts at `from` ends. */
function endOfWord(text: string, from: number, open: string): number {
  let i = from;
  while (i < text.length && text[i] !== open && !/[\s|;&]/.test(text[i])) {
    if (text[i] === '"' || text[i] === "'") {
      const close = endOfQuote(text, i);
      i = close === -1 ? endOfLine(text, i) : close + 1;
    } else i += text[i] === '\\' && text[i + 1] !== '\n' && text[i + 1] !== '\r' ? 2 : 1;
  }
  return Math.min(i, text.length);
}

function maskCommands(text: string, depth = 0): string {
  const openQuoteAt = quoteTracker(text);
  let out = '';
  let done = 0;
  COMMAND_RE.lastIndex = 0;
  for (let match = COMMAND_RE.exec(text); match !== null; match = COMMAND_RE.exec(text)) {
    const open = openQuoteAt(match.index);
    const read = commandReader();
    let at = match.index;
    for (;;) {
      const end = endOfWord(text, at, open);
      const raw = text.slice(at, end);
      const quote = /^["']/.exec(raw)?.[0] ?? '';
      const closes = quote !== '' && raw.length > 1 && raw.endsWith(quote);
      const word = raw.slice(quote.length, closes ? -1 : undefined);
      const secretFrom = read(word);
      const secret = secretFrom === -1 ? '' : word.slice(secretFrom);
      if (secret !== '' && !secret.startsWith(REDACTED_VALUE) && (quote === "'" || !REFERENCE_RE.test(secret))) {
        out += `${text.slice(done, at)}${quote}${word.slice(0, secretFrom)}${REDACTED_VALUE}${closes ? quote : ''}`;
        done = end;
      } else if (quote !== '' && depth < MAX_COMMAND_DEPTH) {
        const inner = maskCommands(word, depth + 1);
        if (inner !== word) {
          out += `${text.slice(done, at)}${quote}${inner}${closes ? quote : ''}`;
          done = end;
        }
      }
      // On to the next word, over a line break the shell joins.
      const gap = matchAt(/(?:[ \t]|\\\r?\n)+/y, text, end);
      at = end + gap.length;
      if (gap === '' || at >= text.length || text[at] === open || /[\s|;&]/.test(text[at])) break;
    }
    COMMAND_RE.lastIndex = Math.max(at, match.index + 1);
  }
  return out + text.slice(done);
}

/** `aws configure set aws_secret_access_key x`, `npm config set //registry/:_authToken x` */
const SET_RE = /(\b(?:configure|config|npm)\s{1,4}set\s{1,4}(?:--?[\w-]{1,40}\s{1,4}){0,4}([^\s=]{1,200})\s{1,4})("[^"\n]{1,2000}"|'[^'\n]{1,2000}'|[^\s]{1,2000})/g;

/** Free text a person or the model wrote. Ordinary sentences stay as they are. */
export function maskSecretsInText(text: string): string {
  let out = maskCommands(maskAnywhere(text));
  out = out.replace(SET_RE, (match, before: string, name: string) => {
    const last = name.split(/[:/.]/).pop() ?? '';
    return isSecretName(last) && !isEverydayName(last) ? `${before}${REDACTED_VALUE}` : match;
  });
  return maskNamed(out);
}

/** `DB_PASSWORD=…` alone on a line, also as an added or removed line of a diff. */
const ENV_LINE_RE = /^([+\- ]?[ \t]{0,40}(?:export[ \t]{1,4})?)([A-Z][A-Z0-9_]{2,80})([ \t]{0,60}=[ \t]{0,60})(\S.*)$/gm;
/** `getEnv('API_KEY')`: a call in source code. */
const CALL_RE = /^(?:await |new )?[A-Za-z_][\w.]{0,80}\(.*\)[;,]?\s*$/;

/** `STORAGE_KEY = "sidebar"`: a constant in source code, which names a place. Environment files have no spaces around `=`. */
const isNamedConstant = (name: string, separator: string, value: string): boolean => {
  const secretParts = partsOf(name).filter(isSecretPart);
  return /^\s+=\s+$/.test(separator) && secretParts.length === 1 && secretParts[0] === 'key' && !/(^|_)(API|ACCESS|PRIVATE|ENCRYPTION|MASTER|SIGNING|LICENSE|SERVICE)_/.test(name)
    && /^(["'`])[\w.:/-]{1,40}\1[;,]?\s*$/.test(value) && !looksLikeToken(value.replace(/["'`;,\s]/g, ''));
};

/**
 * What a command printed, which is often source code: `token: string` in a diff
 * is no secret. Known formats, logins in addresses and environment files are.
 */
export function maskSecretsInOutput(text: string): string {
  return maskAnywhere(text).replace(ENV_LINE_RE, (match, lead: string, name: string, separator: string, value: string) =>
    isSecretName(name) && !isCount(name, value) && !REFERENCE_RE.test(value) && !CALL_RE.test(value) && !isNamedConstant(name, separator, value) ? `${lead}${name}${separator}${REDACTED_VALUE}` : match);
}

// ── Values ──────────────────────────────────────────────────────────────────

/** Deeper than this is not drawn; it bounds a hostile nesting. */
const MAX_DEPTH = 12;
const LABEL_FIELDS = new Set(['name', 'key', 'header', 'field', 'id', 'label', 'variable']);
const VALUE_FIELDS = new Set(['value', 'val', 'content', 'data', 'defaultvalue', 'default']);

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
  const label = entries.find(([key, field]) => LABEL_FIELDS.has(key.toLowerCase()) && typeof field === 'string' && isSecretName(field))
    ?? entries.find(([key, field]) => key.toLowerCase() === 'type' && typeof field === 'string' && /^(password|secret)$/i.test(field));
  const isRecord = entries.some(([key]) => VALUE_FIELDS.has(key.toLowerCase()));
  // Under a secret name every text is hidden, but `tokens: { input: 12 }` still counts.
  return Object.fromEntries(entries.map(([key, field]) => {
    // In { key: 'theme', value: 'dark' } the key is a label, not a secret.
    const isLabel = isRecord && LABEL_FIELDS.has(key.toLowerCase());
    const hidden = secret || (isSecretName(key) && !isLabel) || (label !== undefined && VALUE_FIELDS.has(key.toLowerCase()));
    return [maskAnywhere(key), maskValue(field, hidden, isSecretName(key) || !secret ? key : name, maskText, depth + 1)];
  }));
}

/** A list, which may be a command's arguments: `['deploy', '--api-key', '…']`. */
function maskList(list: readonly unknown[], secret: boolean, name: string, maskText: MaskText, depth: number): unknown[] {
  const read = commandReader();
  return list.map((item, i) => {
    const before = list[i - 1];
    const secretFrom = typeof item === 'string' ? read(item) : -1;
    if (typeof item === 'string' && secretFrom !== -1 && item.length > secretFrom) return `${item.slice(0, secretFrom)}${REDACTED_VALUE}`;
    if (typeof item === 'string' && typeof before === 'string') {
      const isPair = i === 1 && list.length === 2 && isSecretName(before);
      const isFlagValue = /^--?[A-Za-z]/.test(before) && !item.startsWith('-') && isSecretName(before);
      if (isPair || isFlagValue) return REDACTED_VALUE;
      if (/^(-[A-Za-z]{0,8}u|--user|--proxy-user)$/.test(before) && item.includes(':') && !/^\d+:\d+$/.test(item)) return `${item.slice(0, item.indexOf(':') + 1)}${REDACTED_VALUE}`;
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
