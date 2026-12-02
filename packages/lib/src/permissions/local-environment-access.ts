import type { DriveEnvDTO } from '../drive-envs/env-contract';

/** A local machine's owner is the person who enrolled it. */
export function isLocalMachineOwner(userId: string | null | undefined, machine: { ownerId: string | null }): boolean {
  return typeof userId === 'string' && machine.ownerId === userId;
}

/** Client-side eligibility for a built-in assistant's picker. The server authorizes the selected target. */
export function canSelectAssistantEnvironment(env: DriveEnvDTO | undefined, userId: string | undefined): boolean {
  if (!env) return false;
  return env.substrate === 'sprite' || (env.visibleToGlobalAssistant && isLocalMachineOwner(userId, env));
}
