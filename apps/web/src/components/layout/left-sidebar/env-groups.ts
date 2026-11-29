/**
 * Splits one drive group's sessions into its ENVIRONMENTS and its loose
 * sessions — pure and side-effect free, the environment-level counterpart to
 * `session-groups.ts`.
 *
 * The mental model this encodes: a drive contains environments AND sessions at
 * the same level, and an environment contains sessions. A session's `envId`
 * says which filesystem it is a window onto (see the field's docblock on
 * `session-contract.ts`), so grouping by it is grouping by shared disk — not by
 * a label someone attached.
 *
 * Two rules are borrowed from `session-groups.ts` deliberately, because they
 * are the same two problems one level down:
 *
 *  - **The listing is the roster.** Every environment the drive returns gets a
 *    group even with zero sessions. An environment is infrastructure the user
 *    deliberately created and pays for; it does not disappear when nothing is
 *    running in it, and a surface that hid empty ones would make "my
 *    environment is gone" the normal reading of an idle afternoon.
 *  - **A session is never dropped.** A session naming an environment the
 *    listing omits (a member whose env read failed, a row deleted between the
 *    two fetches) becomes an ORPHAN group rather than vanishing, with a null
 *    name the render layer falls back from.
 */

import type { DriveEnvDTO, DriveEnvStatus } from '@pagespace/lib/drive-envs/env-contract';

export interface EnvGroup<T> {
  envId: string;
  /** Null for an orphan — an env a session names but the drive's listing did not return. */
  envName: string | null;
  /** Null for an orphan, for the same reason: there is no row here to derive one from. */
  status: DriveEnvStatus | null;
  /**
   * What runs the env. Carried so the row can withhold Sprite-only actions
   * (new session, rebuild) from a LOCAL env until the bridge transport exists;
   * null for an orphan.
   */
  substrate: DriveEnvDTO['substrate'] | null;
  /** A LOCAL env's machine label ("jono-macstudio"); null for a Sprite env or an orphan. */
  machineLabel: string | null;
  /**
   * A LOCAL env's enrollment fact: `false` is AWAITING ENROLLMENT — the one
   * state the row offers "Show a new code" in. Null for a Sprite env or an
   * orphan (the question does not apply).
   */
  enrolled: boolean | null;
  /**
   * A LOCAL env's OWNER (`drive_env_local.ownerId`): the row shows the live
   * activity panel to this user and to nobody else ([D-6]). Null for a Sprite
   * env, an orphan, or a dead local env whose owner was erased.
   */
  ownerId: string | null;
  /** The owner's Home env — never deletable (Rebuild wipes it). False for an orphan. */
  isHome: boolean;
  sessions: T[];
}

/** Not exported — nothing outside this module names it; callers infer it from `partitionSessionsByEnv`. */
interface EnvPartition<T> {
  envGroups: EnvGroup<T>[];
  /** The drive's ordinary ephemeral sessions — each owns its own sandbox. */
  looseSessions: T[];
}

function byEnvDisplayName<T>(a: EnvGroup<T>, b: EnvGroup<T>): number {
  const nameA = a.envName ?? a.envId;
  const nameB = b.envName ?? b.envId;
  return nameA.localeCompare(nameB) || a.envId.localeCompare(b.envId);
}

export function partitionSessionsByEnv<T extends { envId: string | null }>(
  sessions: readonly T[],
  envs: readonly DriveEnvDTO[],
): EnvPartition<T> {
  const sessionsByEnv = new Map<string, T[]>();
  const looseSessions: T[] = [];
  for (const session of sessions) {
    // Truthiness rather than `!== null`: an older client bundle (or a listing
    // served mid-deploy) can hand back a session with the field simply absent,
    // and "I do not know" has to read as the ephemeral default — never as a
    // group keyed on `undefined`, which would collect every such session into
    // one phantom environment.
    if (!session.envId) {
      looseSessions.push(session);
      continue;
    }
    sessionsByEnv.set(session.envId, [...(sessionsByEnv.get(session.envId) ?? []), session]);
  }

  const listedIds = new Set(envs.map((env) => env.id));

  const listedGroups = envs
    .map((env) => ({
      envId: env.id,
      envName: env.name,
      status: env.status,
      substrate: env.substrate,
      machineLabel: env.substrate === 'local' ? env.label : null,
      enrolled: env.substrate === 'local' ? env.enrolled : null,
      ownerId: env.substrate === 'local' ? env.ownerId : null,
      isHome: env.isHome,
      sessions: sessionsByEnv.get(env.id) ?? [],
    }))
    .sort(byEnvDisplayName);

  const orphanGroups = [...sessionsByEnv.keys()]
    .filter((envId) => !listedIds.has(envId))
    .map((envId) => ({
      envId,
      envName: null,
      status: null,
      substrate: null,
      machineLabel: null,
      enrolled: null,
      ownerId: null,
      isHome: false,
      sessions: sessionsByEnv.get(envId) ?? [],
    }))
    .sort(byEnvDisplayName);

  return { envGroups: [...listedGroups, ...orphanGroups], looseSessions };
}

/**
 * Splits a drive's LOOSE (ephemeral) sessions into the ones still current and
 * the "previous" ones — the per-conversation sandboxes that piled up before the
 * drive had a Home env (single-sandbox model). Pure.
 *
 * Previous means "created before Home existed", not "ephemeral": once Home is
 * there every auto-created session runs in it, so an ephemeral session made
 * AFTER it is one somebody chose on purpose ("New sandbox") and stays where it
 * was. The previous ones are not ended automatically — they may hold files —
 * so the sidebar lists them apart with an explicit "End all".
 */
export function splitPreviousSessions<T extends { createdAt: string }>(
  looseSessions: readonly T[],
  envs: readonly DriveEnvDTO[],
): { current: T[]; previous: T[] } {
  const home = envs.find((env) => env.isHome);
  if (!home) return { current: [...looseSessions], previous: [] };
  const homeBorn = Date.parse(home.createdAt);
  const current: T[] = [];
  const previous: T[] = [];
  for (const session of looseSessions) {
    (Date.parse(session.createdAt) < homeBorn ? previous : current).push(session);
  }
  return { current, previous };
}
