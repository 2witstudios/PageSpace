/**
 * What the credential plane's own main-DB role (`credential_plane`, ADR 0005 §10b "Main-DB login") must be granted,
 * and the startup probe that checks the live role against it.
 *
 * The grants are applied by hand from PageSpace-Deploy `fly/plane-main-db-role.sql`, so they can drift from what the
 * plane's code queries. In production the role lacked `model_key_cleanup_refs` after that file gained its grant:
 * every model-key save failed at the plane's fence check with "permission denied", and the plane said nothing. The
 * plane now probes each privilege below with Postgres's `has_*_privilege` functions before it listens, and refuses to
 * start naming the exact GRANT that is missing (as it already refuses to start when its crypto self-check fails).
 *
 * Keep this list in step with that file: a plane change that queries another main-DB table adds its grant there AND
 * here. Advisory locks need no grant.
 */

export type PlaneMainDbPrivilege =
  | { readonly kind: 'table'; readonly object: string; readonly privilege: 'SELECT' | 'INSERT' | 'UPDATE' | 'DELETE' }
  | { readonly kind: 'column'; readonly object: string; readonly column: string; readonly privilege: 'SELECT' }
  | { readonly kind: 'sequence'; readonly object: string; readonly privilege: 'USAGE' };

const table = (object: string, ...privileges: Array<'SELECT' | 'INSERT' | 'UPDATE' | 'DELETE'>): PlaneMainDbPrivilege[] =>
  privileges.map((privilege) => ({ kind: 'table', object, privilege }));

/** The role the grants file creates. */
export const PLANE_MAIN_DB_ROLE = 'credential_plane';

export const PLANE_MAIN_DB_PRIVILEGES: readonly PlaneMainDbPrivilege[] = [
  // Account rows (create, rotate, revoke, delete), approvals, bindings, delegations.
  ...table('agent_accounts', 'SELECT', 'INSERT', 'UPDATE', 'DELETE'),
  ...table('agent_account_approvals', 'SELECT', 'INSERT', 'UPDATE'),
  ...table('agent_account_bindings', 'SELECT'),
  ...table('agent_account_delegations', 'SELECT'),
  // One-use grant nonces (replay store).
  ...table('agent_account_grant_nonces', 'SELECT', 'INSERT', 'DELETE'),
  // Model-key cleanup refs (ADR 0009): the fenced first write reads one; the abandoned-key sweep fences and clears them.
  ...table('model_key_cleanup_refs', 'SELECT', 'UPDATE', 'DELETE'),
  // The audit chain: append, and read only the head.
  ...table('security_audit_log', 'INSERT'),
  { kind: 'column', object: 'security_audit_log', column: 'chain_seq', privilege: 'SELECT' },
  { kind: 'column', object: 'security_audit_log', column: 'event_hash', privilege: 'SELECT' },
  { kind: 'sequence', object: 'security_audit_log_chain_seq_seq', privilege: 'USAGE' },
];

export type PrivilegeQuery = (sql: string, params: readonly unknown[]) => Promise<{ readonly rows: ReadonlyArray<Record<string, unknown>> }>;

/** The GRANT statement that would add `p`, as the grants file writes it. */
function grantFor(p: PlaneMainDbPrivilege): string {
  if (p.kind === 'column') return `GRANT ${p.privilege} (${p.column}) ON ${p.object} TO ${PLANE_MAIN_DB_ROLE}`;
  if (p.kind === 'sequence') return `GRANT ${p.privilege} ON SEQUENCE ${p.object} TO ${PLANE_MAIN_DB_ROLE}`;
  return `GRANT ${p.privilege} ON ${p.object} TO ${PLANE_MAIN_DB_ROLE}`;
}

/** Checked for the CONNECTED role (`current_user`), so it holds whatever role the plane's DATABASE_URL names. */
function probeFor(p: PlaneMainDbPrivilege): { readonly sql: string; readonly params: readonly unknown[] } {
  if (p.kind === 'column') return { sql: 'SELECT has_column_privilege($1, $2, $3) AS granted', params: [p.object, p.column, p.privilege] };
  if (p.kind === 'sequence') return { sql: 'SELECT has_sequence_privilege($1, $2) AS granted', params: [p.object, p.privilege] };
  return { sql: 'SELECT has_table_privilege($1, $2) AS granted', params: [p.object, p.privilege] };
}

/** An error's class and Postgres/Node code: enough to act on, never a message that could carry data. */
export function describeErrorClass(error: unknown): string {
  const name = error instanceof Error ? error.name : 'unknown';
  const code = typeof error === 'object' && error !== null ? (error as { code?: unknown }).code : undefined;
  return typeof code === 'string' ? `${name} ${code}` : name;
}

/**
 * The GRANT statements the connected role is missing (`ok: true`), or `ok: false` when the probe itself could not run
 * (the database unreachable), which is not the same as a clean role. A table that does not exist yet (a migration
 * not run) also fails the probe.
 */
export async function findMissingPlaneMainDbPrivileges(
  query: PrivilegeQuery,
): Promise<{ readonly ok: true; readonly missing: readonly string[] } | { readonly ok: false; readonly error: string }> {
  const missing: string[] = [];
  try {
    for (const privilege of PLANE_MAIN_DB_PRIVILEGES) {
      const { sql, params } = probeFor(privilege);
      const { rows } = await query(sql, params);
      if (rows[0]?.granted !== true) missing.push(grantFor(privilege));
    }
  } catch (error) {
    return { ok: false, error: describeErrorClass(error) };
  }
  return { ok: true, missing };
}
