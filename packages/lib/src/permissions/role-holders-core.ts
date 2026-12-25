/** Who holds a custom role, and how to say it. Pure: the drive settings use it in the browser. */

const KINDS = [
  ['people', 'person', 'people'],
  ['agents', 'agent', 'agents'],
  ['apiKeys', 'API key', 'API keys'],
  ['invites', 'open invite', 'open invites'],
  ['shareLinks', 'share link', 'share links'],
] as const;

export type RoleHolders = Record<(typeof KINDS)[number][0], number>;

/** Like "2 people and 1 agent", or null when nobody holds the role. */
export function describeRoleHolders(holders: Partial<RoleHolders>): string | null {
  const parts = KINDS.flatMap(([kind, one, many]) => {
    const count = holders[kind] ?? 0;
    return count > 0 ? [`${count} ${count === 1 ? one : many}`] : [];
  });
  if (parts.length < 2) return parts[0] ?? null;
  return `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}`;
}

export const ROLE_IN_USE_CODE = 'role_in_use';

/** Why a role was not deleted, for whoever cannot be asked to confirm: the API, the AI, an undo. */
export function roleInUseMessage(holders: RoleHolders): string | null {
  const who = describeRoleHolders(holders);
  return who && `This role is in use by ${who}. Give them another role first, or delete it in the drive settings.`;
}

export interface HeldRole {
  name: string;
  holders: Partial<RoleHolders>;
}

/** Like "Readers (2 people and 1 agent)", or null without any role. */
export function describeHeldRoles(roles: readonly HeldRole[]): string | null {
  const parts = roles.map(({ name, holders }) => `${name} (${describeRoleHolders(holders) ?? 'nobody'})`);
  return parts.length > 0 ? parts.join('; ') : null;
}

/** Why a restore was not done yet. */
export function removedRolesMessage(roles: readonly HeldRole[]): string {
  return `This restore removes roles that are in use and not in the backup: ${describeHeldRoles(roles)}. Look at the restore preview again to confirm.`;
}

/** The holders in a refused deletion's answer, or null when it was refused for another reason. */
export function roleHoldersOf(answer: unknown): Partial<RoleHolders> | null {
  const { code, holders } = (answer ?? {}) as { code?: unknown; holders?: Partial<RoleHolders> };
  return code === ROLE_IN_USE_CODE && holders ? holders : null;
}
