/**
 * Per-request loader for the user's and drive's commands: the skill router's
 * candidates and the tool_search corpus entries. Membership is re-verified
 * here — the requested drive id is caller knowledge, not a trusted fact —
 * mirroring the command resolver's contract. Any failure degrades to no
 * commands: capability discovery must never fail a chat request.
 *
 * Nothing here is rendered into a prompt. The router injects the bodies of the
 * skills it selects; everything else is found with tool_search.
 */

import { isUserDriveMember } from '@pagespace/lib/permissions/permissions';
import { loggers } from '@pagespace/lib/logging/logger-config';
import type { CommandSummary } from '@pagespace/lib/commands/command-core';
import { loadAvailableCommands } from './available-commands';
import { commandsToSearchEntries, type SkillSearchEntry } from '@/lib/ai/core/skill-catalog';
import type { AccessActor } from '@pagespace/lib/permissions/access-actor';

export interface UserCommandCatalog {
  /** The user's and drive's commands (precedence winners, built-ins excluded). */
  commands: CommandSummary[];
  /** The same commands as tool_search corpus entries. */
  searchEntries: SkillSearchEntry[];
}

export const EMPTY_USER_COMMAND_CATALOG: UserCommandCatalog = { commands: [], searchEntries: [] };

export async function loadUserCommandCatalog(
  actor: AccessActor,
  requestedDriveId: string | null,
): Promise<UserCommandCatalog> {
  try {
    const driveId =
      requestedDriveId && (await isUserDriveMember(actor, requestedDriveId))
        ? requestedDriveId
        : null;
    const { winners } = await loadAvailableCommands(actor, driveId);
    return {
      commands: winners.filter((command) => command.scope !== 'builtin'),
      searchEntries: commandsToSearchEntries(winners),
    };
  } catch (error) {
    loggers.ai.error('User command catalog failed; proceeding without it', error as Error);
    return EMPTY_USER_COMMAND_CATALOG;
  }
}
