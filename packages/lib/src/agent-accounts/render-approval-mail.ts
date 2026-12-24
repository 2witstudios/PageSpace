/**
 * `renderApprovalMail` — the email inside a Gmail send or draft request, as the approval card shows it.
 * Gmail takes the whole message encoded, which nobody can read. Decoded by the server from the same
 * bytes the digest covers. Pure.
 *
 * The card must never look more complete than it is, so this reads strictly: what a mail program could
 * read in more than one way is not guessed at. The message is then `unreadable`, or a note names what is
 * not shown. The encoded request stays on the card in every case.
 */
import { cutReadable, type CutText } from './render-approval-body';

export type MailNote =
  | 'html_differs'
  | 'repeated_header'
  | 'undecoded_header'
  | 'undecoded_part'
  | 'unshown_parts'
  | 'text_outside_parts'
  | 'other_fields'
  | 'in_thread';

export type ApprovalMail =
  | {
      readonly kind: 'message';
      readonly draft: boolean;
      /** From, To, Cc, Bcc, Reply-To and Subject, each as often as the message has it. */
      readonly fields: readonly { readonly name: string; readonly value: CutText }[];
      readonly text: CutText | null;
      /** The HTML version as written, unless it plainly says the same as the text. */
      readonly html: CutText | null;
      readonly attachments: readonly { readonly name: string | null; readonly type: string; readonly bytes: number | null }[];
      /** Names of headers whose values the card does not show. */
      readonly otherHeaders: readonly string[];
      readonly notes: readonly MailNote[];
    }
  /** Sends a draft by its id: the message is not in the request. */
  | { readonly kind: 'saved_draft' }
  | { readonly kind: 'unreadable' };

const FIELD_MAX_CHARS = 1_000;
const NAME_MAX_CHARS = 200;
const TEXT_MAX_CHARS = 5_000;
const MAX_FIELDS = 20;
const MAX_PARTS = 50;
const MAX_DEPTH = 5;

const ORIGIN = 'https://gmail.googleapis.com:443';
const CALL = /^(\/upload)?\/gmail\/v1\/users\/[^/]+\/(messages\/send|drafts\/send|drafts(?:\/[^/]+)?)$/;

const FIELDS: ReadonlyMap<string, string> = new Map([['from', 'From'], ['to', 'To'], ['cc', 'Cc'], ['bcc', 'Bcc'], ['reply-to', 'Reply-To'], ['subject', 'Subject']]);
/** Say nothing a person needs to approve. */
const PLUMBING: ReadonlySet<string> = new Set(['mime-version', 'content-type', 'content-transfer-encoding', 'content-disposition', 'date', 'message-id', 'in-reply-to', 'references']);
const ONCE: ReadonlySet<string> = new Set(['content-type', 'content-transfer-encoding', 'content-disposition']);

class Unreadable extends Error {}

type Headers = readonly (readonly [name: string, value: string])[];
type Part = { readonly headers: Headers; readonly body: string };

/** Bytes are held as text with one character per byte until a charset is known. */
const toBytes = (binary: string): Uint8Array => Buffer.from(binary, 'latin1');

/** Strict base64, plain or URL-safe: anything a decoder could skip or repair is null. */
function fromBase64(text: string): string | null {
  const plain = text.replace(/-/g, '+').replace(/_/g, '/').replace(/={1,2}$/, '');
  if (!/^[A-Za-z0-9+/]*$/.test(plain)) return null;
  const bytes = Buffer.from(plain, 'base64');
  return bytes.toString('base64').replace(/=+$/, '') === plain ? bytes.toString('latin1') : null;
}

function fromQuotedPrintable(text: string): string | null {
  const joined = text.replace(/=[ \t]{0,20}\n/g, '');
  if (/=(?![0-9a-f]{2})/i.test(joined)) return null;
  return joined.replace(/=([0-9a-f]{2})/gi, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)));
}

function inCharset(binary: string, charset: string): string | null {
  const name = charset.toLowerCase();
  if (name === 'us-ascii' && /[^\x00-\x7f]/.test(binary)) return null;
  const label = name === 'us-ascii' || name === 'utf8' ? 'utf-8' : name;
  if (!['utf-8', 'iso-8859-1', 'windows-1252'].includes(label)) return null;
  try {
    const text = new TextDecoder(label, { fatal: true, ignoreBOM: true }).decode(toBytes(binary));
    return text.includes('\u0000') ? null : text;
  } catch {
    return null;
  }
}

function readPart(source: string): Part {
  const lines = source.split('\n');
  const end = lines.indexOf('');
  const headers: [string, string][] = [];
  for (const line of end < 0 ? lines : lines.slice(0, end)) {
    // Some programs end the headers at a line of spaces, others read on.
    if (line.trim() === '') throw new Unreadable();
    const last = headers[headers.length - 1];
    if (/^[ \t]/.test(line) && last !== undefined) {
      last[1] += line;
      continue;
    }
    const at = line.indexOf(':');
    const name = line.slice(0, at);
    if (at < 1 || !/^[!-9;-~]+$/.test(name)) throw new Unreadable();
    headers.push([name.toLowerCase(), line.slice(at + 1)]);
  }
  for (const name of ONCE) if (headers.filter(([given]) => given === name).length > 1) throw new Unreadable();
  return { headers, body: end < 0 ? '' : lines.slice(end + 1).join('\n') };
}

const headerOf = (part: Part, name: string): string | undefined => part.headers.find(([given]) => given === name)?.[1].trim();

/** `type/subtype; name=value; name="value"`. Null for anything that is not exactly that, or names a value twice. */
function readParameters(header: string): { readonly value: string; readonly parameters: ReadonlyMap<string, string> } | null {
  const parameter = /;\s*([\w!#$%&'*+.^`|~-]+)=("(?:[^"\\]|\\.)*"|[^\s";]+)\s*/y;
  const value = /^[\w!#$&^.+/-]+/.exec(header)?.[0];
  if (value === undefined) return null;
  const parameters = new Map<string, string>();
  parameter.lastIndex = value.length + (/^\s*/.exec(header.slice(value.length))?.[0].length ?? 0);
  let read = parameter.lastIndex;
  for (let match = parameter.exec(header); match !== null; match = parameter.exec(header)) {
    const name = (match[1] ?? '').toLowerCase();
    const given = match[2] ?? '';
    if (parameters.has(name)) return null;
    parameters.set(name, given.startsWith('"') ? given.slice(1, -1).replace(/\\(.)/g, '$1') : given);
    read = parameter.lastIndex;
  }
  return /^;?\s*$/.test(header.slice(read)) ? { value: value.toLowerCase(), parameters } : null;
}

const ENCODED_WORD = /=\?([\w-]{1,40})\?([bq])\?([^?\s]*)\?=/gi;
const ENCODED_RUN = /=\?[\w-]{1,40}\?[bq]\?[^?\s]*\?=(?:[ \t]+=\?[\w-]{1,40}\?[bq]\?[^?\s]*\?=)*/gi;

/** A header's text. In a list of addresses a decoded name goes in quotes: it must not read as another address. */
function readHeaderText(raw: string, addresses: boolean): { readonly text: string; readonly whole: boolean } {
  let whole = true;
  const plain = inCharset(raw.trim(), 'utf-8');
  if (plain === null) return { text: raw.trim(), whole: false };
  const text = plain.replace(ENCODED_RUN, (run) => {
    const words = [...run.matchAll(ENCODED_WORD)];
    const charset = (words[0]?.[1] ?? '').toLowerCase();
    // A character can be split over two words, so their bytes are joined first.
    let bytes = '';
    for (const [, given = '', encoding = '', content = ''] of words) {
      const part = encoding.toLowerCase() === 'b' ? fromBase64(content) : fromQuotedPrintable(content.replace(/_/g, ' '));
      if (part === null || given.toLowerCase() !== charset) {
        whole = false;
        return run;
      }
      bytes += part;
    }
    const decoded = inCharset(bytes, charset);
    if (decoded === null) {
      whole = false;
      return run;
    }
    return addresses ? JSON.stringify(decoded) : decoded;
  });
  return { text, whole: whole && !text.includes('=?') };
}

/** One line: a line break inside a value could pass for the next field. */
const oneLine = (text: string, max: number): CutText =>
  cutReadable(text.replace(/\r/g, '\\u000d').replace(/\n/g, '\\u000a'), max);

function decodedBody(part: Part): string | null {
  const encoding = (headerOf(part, 'content-transfer-encoding') ?? '7bit').toLowerCase();
  if (encoding === 'base64') return fromBase64(part.body.replace(/[ \t\n]/g, ''));
  if (encoding === 'quoted-printable') return fromQuotedPrintable(part.body);
  return ['7bit', '8bit', 'binary'].includes(encoding) ? part.body : null;
}

const SIMPLE_TAG = /<\/?(?:html|body|div|p|br|span|b|strong|i|em|u|ul|ol|li|blockquote|pre|code|h[1-6])\s*\/?>/gi;
const PLAIN_LINK = /<a href="([^"<>]*)">([^<>]*)<\/a>/gi;
const ENTITIES: Readonly<Record<string, string>> = { '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'", '&nbsp;': ' ' };
const withoutSpace = (text: string): string => text.replace(/\s+/g, '');

/** Only for HTML so simple that it cannot say, link or hide anything else. In doubt, it differs. */
function saysTheSame(html: string, text: string): boolean {
  let honest = true;
  const bare = html
    .replace(PLAIN_LINK, (_, address: string, label: string) => {
      if (withoutSpace(address) !== withoutSpace(label)) honest = false;
      return label;
    })
    .replace(SIMPLE_TAG, '');
  if (!honest || /[<>]/.test(bare) || /&(?!(?:amp|lt|gt|quot|#39|nbsp);)/i.test(bare)) return false;
  return withoutSpace(bare.replace(/&(?:amp|lt|gt|quot|#39|nbsp);/g, (entity) => ENTITIES[entity] ?? entity)) === withoutSpace(text);
}

type Found = { texts: string[]; htmls: string[]; attachments: { name: string | null; type: string; bytes: number | null }[]; notes: Set<MailNote>; parts: number };

function attachmentName(parameters: readonly ReadonlyMap<string, string>[], notes: Set<MailNote>): string | null {
  const names = new Set<string>();
  for (const map of parameters) {
    for (const [key, value] of map) {
      const base = key.split('*')[0];
      if (base !== 'filename' && base !== 'name') continue;
      if (key === base) {
        const { text, whole } = readHeaderText(value, false);
        if (!whole) notes.add('undecoded_header');
        names.add(text);
        continue;
      }
      const extended = key === `${base}*` ? /^utf-8'[\w-]*'(.*)$/i.exec(value)?.[1] : undefined;
      try {
        if (extended === undefined) throw new Unreadable();
        names.add(decodeURIComponent(extended));
      } catch {
        notes.add('undecoded_header');
        names.add(value);
      }
    }
  }
  // Two different names: programs choose differently, so both are shown.
  return names.size === 0 ? null : oneLine([...names].join(' / '), NAME_MAX_CHARS).text;
}

function walk(part: Part, depth: number, found: Found): void {
  found.parts += 1;
  if (found.parts > MAX_PARTS || depth > MAX_DEPTH) {
    found.notes.add('unshown_parts');
    return;
  }
  const type = readParameters(headerOf(part, 'content-type') ?? 'text/plain');
  if (type === null || !/^[^/]+\/[^/]+$/.test(type.value)) throw new Unreadable();

  if (type.value.startsWith('multipart/')) {
    const boundary = type.parameters.get('boundary');
    const encoding = (headerOf(part, 'content-transfer-encoding') ?? '7bit').toLowerCase();
    if (boundary === undefined || boundary === '' || !['7bit', '8bit', 'binary'].includes(encoding)) throw new Unreadable();
    const sections: string[][] = [[]];
    let closed = false;
    for (const line of part.body.split('\n')) {
      if (!line.startsWith(`--${boundary}`)) {
        sections[sections.length - 1]?.push(line);
        continue;
      }
      const rest = line.slice(boundary.length + 2).trimEnd();
      // Some programs take any line that starts this way for the boundary.
      if (closed || (rest !== '' && rest !== '--')) throw new Unreadable();
      closed = rest === '--';
      sections.push([]);
    }
    if (!closed) throw new Unreadable();
    const outside = [sections[0], sections[sections.length - 1]];
    if (outside.some((lines) => lines?.some((line) => line.trim() !== ''))) found.notes.add('text_outside_parts');
    for (const lines of sections.slice(1, -1)) walk(readPart(lines.join('\n')), depth + 1, found);
    return;
  }

  const given = headerOf(part, 'content-disposition');
  const disposition = given === undefined ? undefined : readParameters(given);
  if (disposition === null) found.notes.add('undecoded_header');
  const name = attachmentName([disposition?.parameters ?? new Map(), type.parameters], found.notes);
  const body = decodedBody(part);
  const inline = disposition === undefined || disposition?.value === 'inline';
  if (inline && name === null && (type.value === 'text/plain' || type.value === 'text/html')) {
    const text = body === null ? null : inCharset(body, type.parameters.get('charset') ?? 'us-ascii');
    if (text === null) {
      found.notes.add('undecoded_part');
      found.attachments.push({ name: null, type: type.value, bytes: body === null ? null : body.length });
    } else (type.value === 'text/plain' ? found.texts : found.htmls).push(text);
    return;
  }
  if (body === null) found.notes.add('undecoded_part');
  found.attachments.push({ name, type: type.value.slice(0, 100), bytes: body === null ? null : body.length });
}

function readMessage(source: string, draft: boolean, notes: Set<MailNote>): ApprovalMail {
  const normal = source.replace(/\r\n/g, '\n');
  if (/[\r\u0000]/.test(normal)) throw new Unreadable();
  const message = readPart(normal);
  const found: Found = { texts: [], htmls: [], attachments: [], notes, parts: 0 };
  walk(message, 0, found);

  const fields: { name: string; value: CutText }[] = [];
  const others = new Set<string>();
  for (const [key, label] of FIELDS) {
    const values = message.headers.filter(([name]) => name === key);
    if (values.length > 1) notes.add('repeated_header');
    for (const [, raw] of values) {
      const { text, whole } = readHeaderText(raw, key !== 'subject');
      if (!whole) notes.add('undecoded_header');
      if (fields.length < MAX_FIELDS) fields.push({ name: label, value: oneLine(text, FIELD_MAX_CHARS) });
      else others.add(key);
    }
  }
  for (const [name] of message.headers) if (!FIELDS.has(name) && !PLUMBING.has(name)) others.add(name);

  const text = found.texts.join('\n\n');
  const html = found.htmls.join('\n\n');
  const differs = found.htmls.length > 0 && !(found.htmls.length === 1 && found.texts.length === 1 && saysTheSame(html, text));
  if (differs) notes.add('html_differs');
  const names = [...others].map((name) => oneLine(name, 60).text);
  return {
    kind: 'message',
    draft,
    fields,
    text: found.texts.length === 0 ? null : cutReadable(text, TEXT_MAX_CHARS),
    html: differs ? cutReadable(html, TEXT_MAX_CHARS) : null,
    attachments: found.attachments,
    otherHeaders: names.length > MAX_FIELDS ? [...names.slice(0, MAX_FIELDS), `+${names.length - MAX_FIELDS}`] : names,
    notes: [...notes],
  };
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const countKeys = (value: unknown): number =>
  Array.isArray(value) ? value.reduce<number>((sum, item) => sum + countKeys(item), 0)
    : isObject(value) ? Object.values(value).reduce<number>((sum, item) => sum + 1 + countKeys(item), 0) : 0;

/** JSON in which no name is given twice: which one counts is up to whoever reads it. */
function readJson(body: Uint8Array): Record<string, unknown> {
  const text = new TextDecoder('utf-8', { fatal: true }).decode(body);
  const value: unknown = JSON.parse(text);
  const names = [...text.matchAll(/"(?:[^"\\]|\\.)*"\s*(:?)/g)].filter((match) => match[1] === ':').length;
  if (!isObject(value) || names !== countKeys(value)) throw new Unreadable();
  return value;
}

/** Undefined for every request that is not one of Gmail's own send or draft calls. */
export function renderApprovalMail({ method, origin, path, headers, body }: {
  readonly method: string;
  readonly origin: string;
  readonly path: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: Uint8Array;
}): ApprovalMail | undefined {
  const [, upload, call = ''] = CALL.exec(path) ?? [];
  if (origin !== ORIGIN || call === '' || body.byteLength === 0) return undefined;
  if (method !== 'POST' && method !== 'PUT') return undefined;
  const draft = !call.endsWith('/send');
  try {
    const type = readParameters((Object.entries(headers).find(([name]) => name.trim().toLowerCase() === 'content-type')?.[1] ?? 'application/json').trim());
    const notes = new Set<MailNote>();
    if (upload !== undefined) {
      if (type?.value !== 'message/rfc822') return { kind: 'unreadable' };
      return readMessage(Buffer.from(body).toString('latin1'), draft, notes);
    }
    if (type?.value !== 'application/json') return { kind: 'unreadable' };
    const request = readJson(body);
    const inDraft = call.startsWith('drafts');
    if (call === 'drafts/send' && typeof request.id === 'string' && Object.keys(request).length === 1) return { kind: 'saved_draft' };
    const message = inDraft ? request.message : request;
    if (!isObject(message) || typeof message.raw !== 'string') return { kind: 'unreadable' };
    const raw = fromBase64(message.raw);
    if (raw === null) return { kind: 'unreadable' };
    if (message.threadId !== undefined) notes.add('in_thread');
    const known = new Set(['raw', 'threadId']);
    if (Object.keys(message).some((name) => !known.has(name)) || (inDraft && Object.keys(request).some((name) => name !== 'message' && name !== 'id'))) notes.add('other_fields');
    return readMessage(raw, draft, notes);
  } catch {
    return { kind: 'unreadable' };
  }
}
