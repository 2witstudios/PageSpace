/**
 * Pure (de)serialization + decision functions for the credential store.
 * No fs/keychain I/O lives here — file-store.ts and keychain.ts are the
 * adapters that call into these functions with data they already fetched.
 *
 * Schema v2 nests a `profiles` map under each host so a personal login and
 * one or more named scoped-token profiles can coexist for the same host
 * (Phase 8 task 3). A v1 file (one unnamed credential per host) is migrated
 * automatically and losslessly on read: each `hosts[host]` becomes
 * `hosts[host].profiles.default` — every existing caller that never passes
 * a profile name keeps reading/writing that same "default" profile, so
 * this is a zero-behavior-change migration for existing users.
 */

import type { PinnedOwnerApproval } from '../env-bridge/lib-core.js';

export const DEFAULT_PROFILE_NAME = 'default';

/**
 * `pagespace login`'s credential: a refresh/access-token pair from the OAuth
 * authorization-code (or device) grant, silently refreshed on use.
 */
export interface OAuthHostCredential {
  readonly kind: 'oauth';
  readonly refreshToken: string;
  readonly clientId: string;
  readonly scopes: readonly string[];
  readonly createdAt: string;
}

/**
 * `pagespace keys create`'s credential: a real `mcp_*` token minted as the
 * result of the same browser-consent flow `login` uses (see
 * `oauth-repository.ts`'s `ok_mcp_token` exchange outcome) — a static bearer
 * secret with no refresh cycle, since `mcp_*` tokens don't expire.
 */
export interface StaticHostCredential {
  readonly kind: 'static';
  readonly token: string;
  readonly scopes: readonly string[];
  readonly createdAt: string;
}

/**
 * A machine enrolled as a local environment (`pagespace env enroll`): the
 * Ed25519 PRIVATE key generated on this machine, the enrollment it belongs
 * to, and the server signing key it pinned in return. Stored under the
 * profile `env:<enrollmentId>` so it never collides with a login or a key.
 * `scopes` is always empty — this is not an API credential; the socket token
 * it can earn (`pagespace env token`) is minted per connection by proving
 * possession of the key, never by presenting it.
 */
export interface MachineHostCredential {
  readonly kind: 'machine';
  /** Base64 PKCS#8 DER. Never printed, never sent. */
  readonly privateKey: string;
  readonly enrollmentId: string;
  readonly envId: string;
  /** Base64 SPKI DER of the server signing key this machine pinned at enrollment. */
  readonly serverPublicKey: string;
  readonly serverKeyId: string;
  /**
   * The OWNER'S passkeys, pinned at enrollment beside the server key
   * (hardening B, leaf B1) — trust on first use, at the one moment the owner
   * is provably at the keyboard. Public keys only, so this adds no secret to
   * a store that already holds the machine's private key.
   *
   * Written ONCE, by `env enroll`. Nothing else writes it: `env connect` only
   * reads it, and no frame can reach it (leaf B5). Absent (or unreadable, in
   * which case it is dropped on read rather than trusted) means the machine
   * cannot prove a human clicked, and it refuses chat approvals rather than
   * accepting the server's word for one.
   */
  readonly ownerApproval?: PinnedOwnerApproval;
  readonly scopes: readonly string[];
  readonly createdAt: string;
}

/**
 * An AI agent's OWN account (`pagespace signup --agent` / `login --agent`;
 * ADR 0008). The durable credential is `secret` — the `ps_agent_*`
 * identity assertion, the only thing that can mint this agent a session — and
 * the refresh token is a cache of the last jwt-bearer exchange: `null` (or a
 * refresh that answers `invalid_grant`) means "exchange the secret again"
 * (`auth/agent-session.ts`). Unlike an `oauth` login, losing the refresh token
 * loses nothing; losing `secret` loses the account, so nothing in this CLI
 * deletes one without being asked to.
 *
 * There is no claim token (security review addendum to ADR 0008): the agent
 * starts and polls a claim with its own access token, and a `claimToken` an
 * older build stored is dropped on read. `contentKeyName` names the stored `static`
 * key this agent minted for itself (an `mcp_` key — content access never rides
 * the account token), which is also what lets `pagespace mcp` use that key on
 * a machine where the agent is the only identity (`auth/agent-machine.ts`).
 */
export interface AgentHostCredential {
  readonly kind: 'agent';
  readonly agentId: string;
  readonly secret: string;
  readonly refreshToken: string | null;
  readonly clientId: string;
  readonly contentKeyName: string | null;
  readonly scopes: readonly string[];
  readonly createdAt: string;
}

export type HostCredential = OAuthHostCredential | StaticHostCredential | MachineHostCredential | AgentHostCredential;

/**
 * The credentials that AUTHENTICATE API calls. A machine credential is not
 * one: the auth resolver never yields it (`auth/resolve.ts`), and the two
 * commands that read the store directly (`logout`, `keys use`) refuse it —
 * normalized at the door rather than as a third branch in every consumer.
 */
export type LoginHostCredential = OAuthHostCredential | StaticHostCredential | AgentHostCredential;

export function isLoginCredential(credential: HostCredential): credential is LoginHostCredential {
  return credential.kind !== 'machine';
}

/** The credential-store profile a machine's identity lives under. */
export function machineProfileName(enrollmentId: string): string {
  return `env:${enrollmentId}`;
}

export interface HostProfiles {
  readonly profiles: Readonly<Record<string, HostCredential>>;
}

export interface CredentialSummary {
  readonly host: string;
  readonly tokenPrefix: string;
}

export interface CredentialsFile {
  readonly version: 2;
  readonly hosts: Readonly<Record<string, HostProfiles>>;
}

export class CredentialsFileFormatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CredentialsFileFormatError';
  }
}

/** Chars of a refresh token safe to show in `list()`/debug output. Never the full token. */
const TOKEN_PREFIX_LENGTH = 12;

export function tokenPrefix(token: string): string {
  return token.slice(0, TOKEN_PREFIX_LENGTH);
}

export function emptyCredentialsFile(): CredentialsFile {
  return { version: 2, hosts: {} };
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((entry) => typeof entry === 'string');
}

/**
 * Validates + copies a raw parsed value (from a credentials file or keychain
 * secret) into a `HostCredential`, or returns `null` if malformed. A missing
 * `kind` is treated as `'oauth'` — every credential stored before this field
 * existed was an OAuth refresh-token credential (`pagespace login`'s only
 * shape at the time), so this is a lossless, zero-migration read of old data,
 * not a guess.
 */
function normalizeHostCredential(value: unknown): HostCredential | null {
  if (typeof value !== 'object' || value === null) return null;
  const candidate = value as Record<string, unknown>;
  const kind = candidate.kind ?? 'oauth';

  if (
    !isStringArray(candidate.scopes) ||
    typeof candidate.createdAt !== 'string' ||
    candidate.createdAt.length === 0
  ) {
    return null;
  }

  if (kind === 'oauth') {
    if (
      typeof candidate.refreshToken !== 'string' ||
      candidate.refreshToken.length === 0 ||
      typeof candidate.clientId !== 'string' ||
      candidate.clientId.length === 0
    ) {
      return null;
    }
    return { kind: 'oauth', refreshToken: candidate.refreshToken, clientId: candidate.clientId, scopes: [...candidate.scopes], createdAt: candidate.createdAt };
  }

  if (kind === 'static') {
    if (typeof candidate.token !== 'string' || candidate.token.length === 0) {
      return null;
    }
    return { kind: 'static', token: candidate.token, scopes: [...candidate.scopes], createdAt: candidate.createdAt };
  }

  if (kind === 'agent') {
    const optional = (value: unknown): string | null | false =>
      value === undefined || value === null ? null : typeof value === 'string' && value.length > 0 ? value : false;
    const refreshToken = optional(candidate.refreshToken);
    const contentKeyName = optional(candidate.contentKeyName);
    if (
      typeof candidate.agentId !== 'string' ||
      candidate.agentId.length === 0 ||
      typeof candidate.secret !== 'string' ||
      candidate.secret.length === 0 ||
      typeof candidate.clientId !== 'string' ||
      candidate.clientId.length === 0 ||
      refreshToken === false ||
      contentKeyName === false
    ) {
      return null;
    }
    return {
      kind: 'agent',
      agentId: candidate.agentId,
      secret: candidate.secret,
      refreshToken,
      clientId: candidate.clientId,
      contentKeyName,
      scopes: [...candidate.scopes],
      createdAt: candidate.createdAt,
    };
  }

  if (kind === 'machine') {
    const fields = ['privateKey', 'enrollmentId', 'envId', 'serverPublicKey', 'serverKeyId'] as const;
    const strings = fields.map((field) => candidate[field]);
    if (!strings.every((value): value is string => typeof value === 'string' && value.length > 0)) {
      return null;
    }
    const [privateKey, enrollmentId, envId, serverPublicKey, serverKeyId] = strings as [string, string, string, string, string];
    const ownerApproval = normalizePinnedOwnerApproval(candidate.ownerApproval);
    return { kind: 'machine', privateKey, enrollmentId, envId, serverPublicKey, serverKeyId, ...(ownerApproval !== null && { ownerApproval }), scopes: [...candidate.scopes], createdAt: candidate.createdAt };
  }

  return null;
}

/**
 * Validates + copies the pinned owner credentials, or `null` for anything that
 * is not exactly the expected shape. FAIL CLOSED and total: a malformed or
 * tampered pinning is DROPPED rather than trusted, which makes the machine
 * refuse chat approvals — strictly stricter, never weaker. An empty
 * `credentials` array is legitimate (the owner had no passkey at enrollment)
 * and is preserved, because it is what the machine reports to the owner.
 */
function normalizePinnedOwnerApproval(value: unknown): PinnedOwnerApproval | null {
  if (typeof value !== 'object' || value === null) return null;
  const candidate = value as Record<string, unknown>;
  const { rpId, origin, credentials } = candidate;
  if (typeof rpId !== 'string' || rpId.length === 0 || typeof origin !== 'string' || origin.length === 0) return null;
  if (!Array.isArray(credentials)) return null;
  const pinned: { credentialId: string; publicKeyCose: string }[] = [];
  for (const entry of credentials) {
    if (typeof entry !== 'object' || entry === null) return null;
    const { credentialId, publicKeyCose } = entry as Record<string, unknown>;
    if (typeof credentialId !== 'string' || credentialId.length === 0 || typeof publicKeyCose !== 'string' || publicKeyCose.length === 0) return null;
    pinned.push({ credentialId, publicKeyCose });
  }
  return { rpId, origin, credentials: pinned };
}

/** Pure copy — the caller already holds a well-typed `HostCredential` (in-memory, this session). */
function toHostCredential(value: HostCredential): HostCredential {
  switch (value.kind) {
    case 'oauth':
      return { kind: 'oauth', refreshToken: value.refreshToken, clientId: value.clientId, scopes: [...value.scopes], createdAt: value.createdAt };
    case 'static':
      return { kind: 'static', token: value.token, scopes: [...value.scopes], createdAt: value.createdAt };
    case 'agent':
      return {
        kind: 'agent',
        agentId: value.agentId,
        secret: value.secret,
        refreshToken: value.refreshToken,
        clientId: value.clientId,
        contentKeyName: value.contentKeyName,
        scopes: [...value.scopes],
        createdAt: value.createdAt,
      };
    case 'machine':
      return {
        kind: 'machine',
        privateKey: value.privateKey,
        enrollmentId: value.enrollmentId,
        envId: value.envId,
        serverPublicKey: value.serverPublicKey,
        serverKeyId: value.serverKeyId,
        ...(value.ownerApproval !== undefined && {
          ownerApproval: { rpId: value.ownerApproval.rpId, origin: value.ownerApproval.origin, credentials: value.ownerApproval.credentials.map((credential) => ({ credentialId: credential.credentialId, publicKeyCose: credential.publicKeyCose })) },
        }),
        scopes: [...value.scopes],
        createdAt: value.createdAt,
      };
  }
}

/** The secret bytes this credential authenticates with — a refresh token (oauth), the raw bearer token itself (static), the agent secret (agent), or the machine's private key (machine). Never the full value in a log/prefix context; callers should still only show `tokenPrefix(credentialSecret(c))`. */
export function credentialSecret(credential: HostCredential): string {
  switch (credential.kind) {
    case 'oauth':
      return credential.refreshToken;
    case 'static':
      return credential.token;
    case 'agent':
      return credential.secret;
    case 'machine':
      return credential.privateKey;
  }
}

/**
 * The parse/migrate constructors below build objects via `Object.fromEntries`
 * rather than `hosts[key] = value` assignment: JSON keys are arbitrary
 * strings, and assigning to a key named `__proto__` would silently set the
 * object's prototype instead of creating the own data property the lookup
 * functions above (`Object.hasOwn`) expect.
 */

/** Validates + copies a raw v1 `hosts` object (one unnamed credential per host). */
function parseHostsV1(rawHosts: Record<string, unknown>): Record<string, HostCredential> {
  return Object.fromEntries(
    Object.entries(rawHosts).map(([host, value]) => {
      const credential = normalizeHostCredential(value);
      if (credential === null) {
        throw new CredentialsFileFormatError(`Credentials file entry for host "${host}" is malformed.`);
      }
      return [host, credential];
    }),
  );
}

/** Pure: folds each v1 host credential into that host's "default" profile. */
function migrateHostsV1ToV2(hostsV1: Readonly<Record<string, HostCredential>>): Record<string, HostProfiles> {
  return Object.fromEntries(
    Object.entries(hostsV1).map(([host, credential]) => [host, { profiles: { [DEFAULT_PROFILE_NAME]: credential } }]),
  );
}

/** Validates + copies a raw v2 `hosts` object (nested `{ profiles: { [name]: HostCredential } }`). */
function parseHostsV2(rawHosts: Record<string, unknown>): Record<string, HostProfiles> {
  return Object.fromEntries(
    Object.entries(rawHosts).map(([host, value]) => {
      if (typeof value !== 'object' || value === null) {
        throw new CredentialsFileFormatError(`Credentials file entry for host "${host}" is malformed.`);
      }
      const rawProfiles = (value as Record<string, unknown>).profiles;
      if (typeof rawProfiles !== 'object' || rawProfiles === null) {
        throw new CredentialsFileFormatError(`Credentials file entry for host "${host}" is missing a "profiles" object.`);
      }
      const profiles = Object.fromEntries(
        Object.entries(rawProfiles as Record<string, unknown>).map(([profileName, profileValue]) => {
          const credential = normalizeHostCredential(profileValue);
          if (credential === null) {
            throw new CredentialsFileFormatError(
              `Credentials file entry for host "${host}" profile "${profileName}" is malformed.`,
            );
          }
          return [profileName, credential];
        }),
      );
      return [host, { profiles }];
    }),
  );
}

export function parseCredentialsFile(raw: string): CredentialsFile {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new CredentialsFileFormatError('Credentials file is not valid JSON.');
  }

  if (typeof parsed !== 'object' || parsed === null) {
    throw new CredentialsFileFormatError('Credentials file must contain a JSON object.');
  }

  const candidate = parsed as Record<string, unknown>;
  if (candidate.version !== 1 && candidate.version !== 2) {
    throw new CredentialsFileFormatError('Unsupported or missing credentials file "version".');
  }
  if (typeof candidate.hosts !== 'object' || candidate.hosts === null) {
    throw new CredentialsFileFormatError('Credentials file is missing a "hosts" object.');
  }

  const rawHosts = candidate.hosts as Record<string, unknown>;
  const hosts = candidate.version === 1 ? migrateHostsV1ToV2(parseHostsV1(rawHosts)) : parseHostsV2(rawHosts);

  return { version: 2, hosts };
}

export function serializeCredentialsFile(file: CredentialsFile): string {
  return `${JSON.stringify(file, null, 2)}\n`;
}

/**
 * Every host/profile lookup below is an `Object.hasOwn` check, never a bare
 * bracket/`in` read: key names are user-supplied (`--key`,
 * `keys create --name`), and a name like `__proto__` or `toString` would
 * otherwise resolve to `Object.prototype` members instead of stored data.
 */
function ownHostProfiles(file: CredentialsFile, host: string): Readonly<Record<string, HostCredential>> | null {
  return Object.hasOwn(file.hosts, host) ? file.hosts[host]!.profiles : null;
}

export function getHost(file: CredentialsFile, host: string, profile: string = DEFAULT_PROFILE_NAME): HostCredential | null {
  const profiles = ownHostProfiles(file, host);
  return profiles !== null && Object.hasOwn(profiles, profile) ? profiles[profile]! : null;
}

export function upsertHost(
  file: CredentialsFile,
  host: string,
  credential: HostCredential,
  profile: string = DEFAULT_PROFILE_NAME,
): CredentialsFile {
  const existingProfiles = ownHostProfiles(file, host) ?? {};
  return {
    version: 2,
    hosts: {
      ...file.hosts,
      [host]: { profiles: { ...existingProfiles, [profile]: toHostCredential(credential) } },
    },
  };
}

export function removeHost(file: CredentialsFile, host: string, profile: string = DEFAULT_PROFILE_NAME): CredentialsFile {
  const existingProfiles = ownHostProfiles(file, host);
  if (existingProfiles === null || !Object.hasOwn(existingProfiles, profile)) {
    return file;
  }

  const remainingProfiles = { ...existingProfiles };
  delete remainingProfiles[profile];

  if (Object.keys(remainingProfiles).length === 0) {
    const hosts = { ...file.hosts };
    delete hosts[host];
    return { version: 2, hosts };
  }

  // Computed-key object literal, not a bracket assignment: same reason the
  // parse/migrate constructors above avoid `hosts[host] = value` — a `host`
  // literally named "__proto__" would otherwise trigger the prototype setter
  // instead of creating an own data property.
  return { version: 2, hosts: { ...file.hosts, [host]: { profiles: remainingProfiles } } };
}

/** Lists every credential NAME stored for the given host (sorted) — names only, never any secret material. */
export function listCredentialNames(file: CredentialsFile, host: string): readonly string[] {
  const profiles = ownHostProfiles(file, host);
  return profiles === null ? [] : Object.keys(profiles).sort((a, b) => a.localeCompare(b));
}

/** Lists every host that has the given profile stored (defaults to "default") — never the full token. */
export function listSummaries(file: CredentialsFile, profile: string = DEFAULT_PROFILE_NAME): readonly CredentialSummary[] {
  return Object.entries(file.hosts)
    .filter(([, hostProfiles]) => Object.hasOwn(hostProfiles.profiles, profile))
    .map(([host, hostProfiles]) => ({ host, tokenPrefix: tokenPrefix(credentialSecret(hostProfiles.profiles[profile]!)) }))
    .sort((a, b) => a.host.localeCompare(b.host));
}

/** Encodes a single host's credential as the secret string stored in a keychain entry. */
export function serializeHostCredential(credential: HostCredential): string {
  return JSON.stringify(toHostCredential(credential));
}

export function parseHostCredential(raw: string): HostCredential {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new CredentialsFileFormatError('Keychain secret is not valid JSON.');
  }
  const credential = normalizeHostCredential(parsed);
  if (credential === null) {
    throw new CredentialsFileFormatError('Keychain secret is malformed.');
  }
  return credential;
}

const SECURE_MODE_MASK = 0o077;

/** True iff `mode` (masked to the low 9 bits) has no group/other read/write/execute bits set. */
export function isSecureMode(mode: number): boolean {
  return (mode & SECURE_MODE_MASK) === 0;
}

export function permissionFixItMessage(path: string, mode: number): string {
  const octal = (mode & 0o777).toString(8).padStart(3, '0');
  return (
    `Refusing to read credentials file at ${path}: mode ${octal} is readable by group/other. ` +
    `Fix with: chmod 600 ${path}`
  );
}
