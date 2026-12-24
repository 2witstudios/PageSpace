import { tool } from 'ai';
import {
  CREATE_ENVIRONMENT_TOOL_NAME,
  SWITCH_ENVIRONMENT_TOOL_NAME,
  createEnvironmentInputSchema,
  switchEnvironmentInputSchema,
  type EnvironmentChangeToolName,
} from '@pagespace/lib/drive-envs/environment-change-wire';

/**
 * Environment changes the assistant may PROPOSE. No `execute`, like
 * `request_env_approval`: the call pauses the turn, the chat shows the person a
 * card, and only their click changes anything (`lib/drive-envs/environment-changes.ts`).
 * Injected by `withEnvApprovalTool`, for the person's own assistant only, so it is
 * never in the registry, `tool_search` or `execute_tool`.
 */
export const environmentChangeTools = {
  [CREATE_ENVIRONMENT_TOOL_NAME]: tool({
    description:
      'Propose a new persistent cloud environment: a named machine in a drive whose files survive between sessions. ' +
      'Use it only when the person asks for a new environment; the conversation already has a machine to run commands on. ' +
      'The person is shown a card with the name, the drive and that it counts toward the plan, and nothing is created unless they press Allow. ' +
      'After calling this, STOP: the outcome comes back as this tool\'s result. ' +
      'If allowed, pass environment.id as environmentId; the machine starts on first use. If denied or refused, nothing was created: say so and do not propose it again unless they ask. ' +
      'It needs an owner or admin of the drive, and cannot connect the person\'s own computer (they do that from New environment in the sidebar).',
    inputSchema: createEnvironmentInputSchema,
  }),
  [SWITCH_ENVIRONMENT_TOOL_NAME]: tool({
    description:
      'Propose moving THIS conversation to another existing environment, so every later call without environmentId runs there. ' +
      "Use it when this conversation's own environment is unavailable (the error lists reachableEnvironments) or when the person asks to work somewhere else. For one command elsewhere, pass environmentId on that call instead. " +
      'Copy the id exactly from reachableEnvironments or list_environments. ' +
      'The person is shown a card naming the environment, and nothing moves unless they press Allow. ' +
      "After calling this, STOP: the outcome comes back as this tool's result. " +
      'Files and running shells on the current machine stay there and are not on the new one. ' +
      'If denied or refused, nothing moved: say so and do not propose it again unless they ask.',
    inputSchema: switchEnvironmentInputSchema,
  }),
} satisfies Record<EnvironmentChangeToolName, unknown>;
