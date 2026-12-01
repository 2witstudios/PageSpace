/**
 * The plane's main-DB privilege self-check (ADR 0005 §10b "Main-DB login"). The plane's role `credential_plane` is
 * granted by hand (PageSpace-Deploy `fly/plane-main-db-role.sql`); in production it lacked
 * `model_key_cleanup_refs`, every model-key save failed at the plane's fence check with "permission denied", and
 * nothing said so. The plane now probes every privilege it needs at startup and names each missing GRANT.
 */
import { describe, expect, it } from 'vitest';
import { findMissingPlaneMainDbPrivileges, PLANE_MAIN_DB_PRIVILEGES, type PlaneMainDbPrivilege } from '../plane-main-db-privileges';

const key = (p: PlaneMainDbPrivilege) => `${p.privilege} ${p.object}${p.kind === 'column' ? `(${p.column})` : ''}`;

/** A probe that answers from a set of held privileges, as Postgres's has_*_privilege functions would. */
function probeHolding(held: ReadonlySet<string>) {
  const asked: Array<{ sql: string; params: readonly unknown[] }> = [];
  const query = async (sql: string, params: readonly unknown[]) => {
    asked.push({ sql, params });
    const [object, columnOrPrivilege, privilege] = params as string[];
    const name = sql.includes('has_column_privilege') ? `${privilege} ${object}(${columnOrPrivilege})` : `${columnOrPrivilege} ${object}`;
    return { rows: [{ granted: held.has(name) }] };
  };
  return { query, asked };
}

describe('findMissingPlaneMainDbPrivileges', () => {
  it('given every privilege held, should report nothing missing', async () => {
    const probe = probeHolding(new Set(PLANE_MAIN_DB_PRIVILEGES.map(key)));
    expect(await findMissingPlaneMainDbPrivileges(probe.query)).toEqual({ ok: true, missing: [] });
  });

  it('given the role without model_key_cleanup_refs (the production drift), should name each missing GRANT', async () => {
    const probe = probeHolding(new Set(PLANE_MAIN_DB_PRIVILEGES.filter((p) => p.object !== 'model_key_cleanup_refs').map(key)));
    expect(await findMissingPlaneMainDbPrivileges(probe.query)).toEqual({
      ok: true,
      missing: [
        'GRANT SELECT ON model_key_cleanup_refs TO credential_plane',
        'GRANT UPDATE ON model_key_cleanup_refs TO credential_plane',
        'GRANT DELETE ON model_key_cleanup_refs TO credential_plane',
      ],
    });
  });

  it('given a missing column or sequence privilege, should name it in GRANT form', async () => {
    const probe = probeHolding(new Set(PLANE_MAIN_DB_PRIVILEGES.filter((p) => p.kind === 'table').map(key)));
    const result = await findMissingPlaneMainDbPrivileges(probe.query);
    expect(result).toEqual({
      ok: true,
      missing: [
        'GRANT SELECT (chain_seq) ON security_audit_log TO credential_plane',
        'GRANT SELECT (event_hash) ON security_audit_log TO credential_plane',
        'GRANT USAGE ON SEQUENCE security_audit_log_chain_seq_seq TO credential_plane',
      ],
    });
  });

  it('given the probe itself failing, should say it could not check rather than report a clean role', async () => {
    const result = await findMissingPlaneMainDbPrivileges(async () => {
      throw Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
    });
    expect(result).toEqual({ ok: false, error: 'Error ECONNREFUSED' });
  });

  it('should require exactly what the model-key fence check and sweep use: SELECT, UPDATE and DELETE on model_key_cleanup_refs', () => {
    expect(PLANE_MAIN_DB_PRIVILEGES.filter((p) => p.object === 'model_key_cleanup_refs').map((p) => p.privilege)).toEqual(['SELECT', 'UPDATE', 'DELETE']);
  });
});
