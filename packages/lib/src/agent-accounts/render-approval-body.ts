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
 * - Anything that is not UTF-8 text is described by its size and type.
 */
import { scrubCredentialShapes } from './filter-response';

/** Kept short because the agent's next turns read the result it sits in. */
export const APPROVAL_BODY_MAX_CHARS = 5_000;

export type ApprovalBody =
  | { readonly kind: 'text'; readonly type: string | null; readonly text: string; readonly shownChars: number; readonly totalChars: number; readonly redacted: boolean }
  | { readonly kind: 'binary'; readonly type: string | null; readonly bytes: number }
  /** A script's request: its body is not written into the chat. */
  | { readonly kind: 'from_script'; readonly type: string | null };

// Controls (tab and line ends stay), direction marks and overrides, separators and zero-width characters (joiners stay: emoji use them).
const DECEPTIVE = /[\u0001-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u061c\u200b\u200e\u200f\u2028-\u202e\u2060-\u2069\ufeff]/g;
const written = (character: string): string => `\\u${character.charCodeAt(0).toString(16).padStart(4, '0')}`;

export function renderApprovalBody({ body, headers }: { readonly body: Uint8Array; readonly headers: Readonly<Record<string, string>> }): ApprovalBody | undefined {
  if (body.byteLength === 0) return undefined;
  const type = Object.entries(headers).find(([name]) => name.trim().toLowerCase() === 'content-type')?.[1].slice(0, 200).replace(DECEPTIVE, written) ?? null;
  let decoded: string;
  try {
    decoded = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(body);
  } catch {
    return { kind: 'binary', type, bytes: body.byteLength };
  }
  if (decoded.includes('\u0000')) return { kind: 'binary', type, bytes: body.byteLength };
  const scrubbed = scrubCredentialShapes(decoded);
  const readable = scrubbed.text.replace(DECEPTIVE, written);
  // Never end on half a character.
  const end = /[\ud800-\udbff]/.test(readable[APPROVAL_BODY_MAX_CHARS - 1] ?? '') && readable.length > APPROVAL_BODY_MAX_CHARS ? APPROVAL_BODY_MAX_CHARS - 1 : APPROVAL_BODY_MAX_CHARS;
  const text = readable.slice(0, end);
  return { kind: 'text', type, text, shownChars: text.length, totalChars: readable.length, redacted: scrubbed.redacted };
}
