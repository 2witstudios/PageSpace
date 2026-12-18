/**
 * The account relay's wire (ADR 0012): line-delimited JSON frames on the exec
 * channel the SERVER opened. Guest → server on stdout:
 *
 *   {"t":"out","d":"<base64>"}       the command's stdout bytes
 *   {"t":"err","d":"<base64>"}       the command's stderr bytes
 *   {"t":"req","id":<n>,"body":"…"} one request from the script (the http_request input, as JSON text)
 *   {"t":"exit","code":<n>}          the command exited
 *
 * Server → guest on stdin: {"t":"res","id":<n>,"body":"…"} (the http_request result, as JSON text).
 *
 * Every guest frame is HOSTILE input with a trustworthy source (ADR 0006 A2).
 * Anything that is not exactly one of the shapes above is `noise`: kept
 * verbatim as output, never acted on (T9). Pure.
 */

export type GuestFrame =
  | { readonly kind: 'out'; readonly data: Buffer }
  | { readonly kind: 'err'; readonly data: Buffer }
  | { readonly kind: 'req'; readonly id: number; readonly body: string }
  | { readonly kind: 'exit'; readonly code: number }
  | { readonly kind: 'noise'; readonly text: string };

/** The longest frame line either side accepts (T11). The stub refuses a request whose frame would exceed it. */
export const RELAY_MAX_FRAME_BYTES = 2 * 1024 * 1024;

const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

export function parseGuestFrame(line: string): GuestFrame {
  const noise: GuestFrame = { kind: 'noise', text: line };
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return noise;
  }
  if (!isRecord(value)) return noise;
  switch (value.t) {
    case 'out':
    case 'err':
      return typeof value.d === 'string' && BASE64.test(value.d) ? { kind: value.t, data: Buffer.from(value.d, 'base64') } : noise;
    case 'req':
      return Number.isSafeInteger(value.id) && (value.id as number) > 0 && typeof value.body === 'string' ? { kind: 'req', id: value.id as number, body: value.body } : noise;
    case 'exit':
      return Number.isSafeInteger(value.code) ? { kind: 'exit', code: value.code as number } : noise;
    default:
      return noise;
  }
}

export function encodeHostResponse({ id, body }: { readonly id: number; readonly body: string }): string {
  return `${JSON.stringify({ t: 'res', id, body })}\n`;
}

export type SplitLine = { readonly ok: true; readonly line: string } | { readonly ok: false; readonly reason: 'line_too_long' };

/**
 * Splits a byte stream into UTF-8 lines, never holding more than
 * `maxLineBytes` of one line (T11): a longer line is reported, not buffered.
 */
export function createLineSplitter({ maxLineBytes }: { readonly maxLineBytes: number }) {
  let pending: Buffer = Buffer.alloc(0);
  let overflowed = false;
  return {
    push(chunk: Buffer): SplitLine[] {
      if (overflowed) return [];
      pending = pending.length === 0 ? chunk : Buffer.concat([pending, chunk]);
      const lines: SplitLine[] = [];
      let newline = pending.indexOf(0x0a);
      while (newline !== -1) {
        if (newline > maxLineBytes) break;
        lines.push({ ok: true, line: pending.subarray(0, newline).toString('utf8') });
        pending = pending.subarray(newline + 1);
        newline = pending.indexOf(0x0a);
      }
      const head = newline === -1 ? pending.length : newline;
      if (head > maxLineBytes) {
        overflowed = true;
        pending = Buffer.alloc(0);
        lines.push({ ok: false, reason: 'line_too_long' });
      }
      return lines;
    },
    flush(): SplitLine[] {
      if (overflowed || pending.length === 0) return [];
      const line = pending.toString('utf8');
      pending = Buffer.alloc(0);
      return [{ ok: true, line }];
    },
  };
}
