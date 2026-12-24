/**
 * `renderApprovalBody` — the body of the exact request a person is asked to approve, as the card
 * shows it. Built by the server from the bytes the digest covers, never from what the agent says
 * about them. Pure.
 *
 * - Text is cut to a fixed length, and the full length is always given: a card must never look
 *   complete when it is not.
 * - Values that look like keys, tokens or passwords are hidden with the same patterns that clean a
 *   response, before the cut, and the card says so. The account's own key is not known here; the
 *   agent never has it either, and only the credential plane adds it.
 * - Characters that are invisible or turn text around are written out (`\u202e`), so the text a
 *   person reads is the text that is sent.
 * - Anything that is not UTF-8 text, or says it is not, is described by its size and type.
 * - The type is the agent's own header, so only a plain `type/subtype` is passed on: no room for a sentence.
 */
import { isUtf8Charset, scrubCredentialShapes } from './filter-response';

/** Kept short because the agent's next turns read the result it sits in. */
export const APPROVAL_BODY_MAX_CHARS = 5_000;

/** Text as the card shows it: cut, with keys hidden and unseen characters written out. */
export type CutText = { readonly text: string; readonly shownChars: number; readonly totalChars: number; readonly redacted: boolean };

export type ApprovalBody =
  | ({ readonly kind: 'text'; readonly type: string | null } & CutText)
  | { readonly kind: 'binary'; readonly type: string | null; readonly bytes: number }
  /** A script's request: its body is not written into the chat. */
  | { readonly kind: 'from_script'; readonly type: string | null };

// Controls (tab and line ends stay), separators, and every character that draws nothing or only directs the text around it.
// The two marks that hold an emoji together stay where they do that, and nowhere else.
const DECEPTIVE = /(?!(?<=\p{Extended_Pictographic}|[0-9#*](?=\ufe0f\u20e3))\ufe0f|(?<=\p{Extended_Pictographic}(?:\ufe0f|\p{Emoji_Modifier})?)\u200d(?=\p{Extended_Pictographic}))[\u0001-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u2028\u2029\u2800\p{Default_Ignorable_Code_Point}\p{Cf}]/gu;
const written = (character: string): string => {
  const code = (character.codePointAt(0) ?? 0).toString(16);
  return code.length > 4 ? `\\u{${code}}` : `\\u${code.padStart(4, '0')}`;
};

/** Text on an approval card: characters that draw nothing, or turn the text around them, are written out. */
export const writeOutUnseen = (text: string): string => text.replace(DECEPTIVE, written);

const PLAIN_TYPE = /^[a-z0-9][a-z0-9.+-]{0,63}\/[a-z0-9][a-z0-9.+-]{0,63}$/i;

export function cutReadable(given: string, max: number): CutText {
  const scrubbed = scrubCredentialShapes(given);
  const readable = writeOutUnseen(scrubbed.text);
  // Never end on half a character.
  const end = /[\ud800-\udbff]/.test(readable[max - 1] ?? '') && readable.length > max ? max - 1 : max;
  const text = readable.slice(0, end);
  return { text, shownChars: text.length, totalChars: readable.length, redacted: scrubbed.redacted };
}

export function renderApprovalBody({ body, headers }: { readonly body: Uint8Array; readonly headers: Readonly<Record<string, string>> }): ApprovalBody | undefined {
  if (body.byteLength === 0) return undefined;
  const header = Object.entries(headers).find(([name]) => name.trim().toLowerCase() === 'content-type')?.[1] ?? '';
  const named = (header.split(';')[0] ?? '').trim();
  const type = PLAIN_TYPE.test(named) ? named : null;
  if (!isUtf8Charset(header)) return { kind: 'binary', type, bytes: body.byteLength };
  let decoded: string;
  try {
    decoded = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(body);
  } catch {
    return { kind: 'binary', type, bytes: body.byteLength };
  }
  if (decoded.includes('\u0000')) return { kind: 'binary', type, bytes: body.byteLength };
  return { kind: 'text', type, ...cutReadable(decoded, APPROVAL_BODY_MAX_CHARS) };
}
