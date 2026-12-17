import { appendFileSync, mkdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';

/**
 * The local bridge's own log: what the worker said and why it stopped,
 * kept on disk so a bridge that died days ago can still be explained.
 * Size-bounded (rotated) and redacted line by line, so it never holds
 * a key, token or signature even if one reaches a message.
 */
export type BridgeLog = { write: (line: string) => void };

type Options = {
  dir: string;
  file?: string;
  /** The largest any one file grows to. */
  maxBytes?: number;
  /** How many files are kept, the current one included. */
  maxFiles?: number;
  now?: () => Date;
};

const REDACTED = '[redacted]';
const SECRET_PATTERNS: ReadonlyArray<[RegExp, (match: string, ...groups: string[]) => string]> = [
  [/-----BEGIN [^-]+-----[\s\S]*?-----END [^-]+-----/g, () => REDACTED],
  [/\b(Bearer|Basic)\s+[^\s"',]+/gi, (_match, scheme) => `${scheme} ${REDACTED}`],
  // A value named like a secret, quoted any way or not: privateKey=…, "token":"…", privateKey: '…'
  [/\b(\w*(?:token|key|secret|signature|password|cookie|credential|session)\w*)(['"]?\s*[:=]\s*['"]?)[^\s"',;}]+/gi, (_match, name, separator) => `${name}${separator}${REDACTED}`],
  // Anything long and opaque enough to be key material (identifiers here are at most 28 characters). A run
  // with slashes is base64 only if it also has a digit or a plus; otherwise it is a path, and is kept.
  [/[A-Za-z0-9+/_-]{32,}={0,2}/g, (run) => (run.includes('/') && !/[\d+]/.test(run) ? run : REDACTED)],
];

export function redactBridgeLogLine(line: string): string {
  return SECRET_PATTERNS.reduce((text, [pattern, replace]) => text.replace(pattern, replace), line);
}

/** `text` cut to at most `maxBytes` of UTF-8, on a character boundary, so one entry can never outgrow a file. */
function truncateUtf8(text: string, maxBytes: number) {
  if (Buffer.byteLength(text) <= maxBytes) return text;
  let kept = '';
  let bytes = 0;
  for (const character of text) {
    const size = Buffer.byteLength(character);
    if (bytes + size > maxBytes) break;
    kept += character;
    bytes += size;
  }
  return kept;
}

export function createBridgeLog({ dir, file = 'local-bridge.log', maxBytes = 1_000_000, maxFiles = 3, now = () => new Date() }: Options): BridgeLog {
  const path = join(dir, file);
  let size: number | undefined;

  const rotate = () => {
    rmSync(`${path}.${maxFiles - 1}`, { force: true });
    for (let index = maxFiles - 2; index >= 1; index -= 1) {
      try { renameSync(`${path}.${index}`, `${path}.${index + 1}`); } catch { /* not there yet */ }
    }
    if (maxFiles > 1) renameSync(path, `${path}.1`);
    else rmSync(path, { force: true });
    size = 0;
  };

  return {
    write(line) {
      try {
        const entry = `${truncateUtf8(`${now().toISOString()} ${redactBridgeLogLine(line.replace(/\n+$/, ''))}`, maxBytes - 1)}\n`;
        const bytes = Buffer.byteLength(entry);
        if (size === undefined) {
          mkdirSync(dir, { recursive: true, mode: 0o700 });
          size = (() => { try { return statSync(path).size; } catch { return 0; } })();
        }
        if (size > 0 && size + bytes > maxBytes) rotate();
        appendFileSync(path, entry, { mode: 0o600 });
        size = (size ?? 0) + bytes;
      } catch {
        // Logging must never take the bridge down; the next write tries again.
        size = undefined;
      }
    },
  };
}
