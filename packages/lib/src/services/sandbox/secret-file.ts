/**
 * Whether a file holds secrets, so a change to it is described by counts only:
 * its old content is never stored with the message or drawn in the chat.
 *
 * By NAME, for files that exist to hold secrets, and by CONTENT, for a literal
 * key or token pasted into any other file. A name list cannot be complete, so
 * it leans towards hiding: a false positive costs a diff, not a leak.
 *
 * Pure: the server decides what to store with it, the chat card what to draw.
 */
import { findLiteralSecrets } from '../../callable-tools/callable-tool-core';

/** Folders that hold credentials, wherever they are. */
const SECRET_FOLDERS = new Set(['.ssh', '.gnupg', '.aws', '.kube', '.docker', '.azure', 'gcloud', 'secrets', '.secrets']);

/** Files whose whole name says it. */
const SECRET_NAMES = new Set([
  '.netrc', '_netrc', '.pgpass', '.my.cnf', '.npmrc', '.yarnrc', '.yarnrc.yml', '.pypirc', '.htpasswd', '.git-credentials', '.dockercfg', '.vault-token',
]);

const SECRET_NAME_PATTERNS: readonly RegExp[] = [
  /^\.env/, // .env, .env.local, .envrc
  /\.env$/, // production.env
  /\.(pem|key|p12|pfx|p8|jks|keystore|ppk|kdbx|asc|gpg|tfvars|tfstate)$/,
  /\.tfvars\.json$|\.tfstate\.backup$/,
  /^id_(rsa|dsa|ecdsa|ed25519)/,
  // `credentials`, `client_secret_123.json`, `api-tokens.yaml`: a data file, not source code about secrets.
  /(^|[._-])(credentials?|secrets?|tokens?|passwords?|passwd|service[_-]?account|private[_-]?key|api[_-]?keys?)([._-][^/]*)?(\.(json|ya?ml|toml|ini|cfg|conf|txt|csv|properties|xml|enc))?$/,
];

/** Source code may be named after secrets without holding any (`secrets.ts`); its content is still checked. */
const SOURCE_CODE = /\.(ts|tsx|js|jsx|mjs|cjs|py|rb|go|rs|java|kt|swift|c|h|cc|cpp|cs|php|sh|sql|md|mdx|html|css|vue|svelte)$/;

export function isSecretFilePath(path: string): boolean {
  const segments = path.toLowerCase().split(/[\\/]+/).filter((segment) => segment !== '');
  const name = segments[segments.length - 1];
  if (name === undefined) return false;
  if (segments.slice(0, -1).some((segment) => SECRET_FOLDERS.has(segment))) return !SOURCE_CODE.test(name);
  if (SECRET_NAMES.has(name)) return true;
  return !SOURCE_CODE.test(name) && SECRET_NAME_PATTERNS.some((pattern) => pattern.test(name));
}

/** Whether what a file held, or holds, must not be stored or drawn as a diff. */
export function holdsSecrets(path: string, ...texts: readonly string[]): boolean {
  return isSecretFilePath(path) || texts.some((text) => findLiteralSecrets(text).length > 0);
}
