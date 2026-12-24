import { z } from 'zod';
import { driveEnvNameSchema, MAX_DRIVE_ENV_NAME_LENGTH } from './env-contract';

/**
 * The wire contract for an ENVIRONMENT CHANGE the assistant proposes and only
 * the person can make: the tool's name and input, what the card is shown, the
 * click, and the recorded outcome.
 *
 * The assistant's tool call is only a question. The card reads it back from
 * `GET /api/ai/environment-changes/<toolCallId>`, the person's click goes to
 * `POST` on the same route, and the SERVER writes the outcome onto the tool
 * call. No client-sent tool result is ever accepted for these tools.
 *
 * To add another change (e.g. moving a session to a different environment):
 * add its tool name here, its `tool()` in `environment-change-tools.ts` and its
 * handler in `lib/drive-envs/environment-changes.ts`. The card, the route and
 * the single-use rule are shared.
 */
export const CREATE_ENVIRONMENT_TOOL_NAME = 'create_environment';
export const ENVIRONMENT_CHANGE_TOOL_NAMES = [CREATE_ENVIRONMENT_TOOL_NAME] as const;
export type EnvironmentChangeToolName = (typeof ENVIRONMENT_CHANGE_TOOL_NAMES)[number];

export function isEnvironmentChangeToolName(name: string): name is EnvironmentChangeToolName {
  return (ENVIRONMENT_CHANGE_TOOL_NAMES as readonly string[]).includes(name);
}

export const createEnvironmentInputSchema = z
  .object({
    name: driveEnvNameSchema.describe(`The environment's name, unique in its drive (1-${MAX_DRIVE_ENV_NAME_LENGTH} characters), e.g. "staging".`),
    driveId: z.string().min(1).max(128).optional().describe("The drive that owns it, copied from list_drives. Omit for the person's Home drive."),
  })
  .strict();

/** What the card shows, written by the server from the stored tool call and the database, never by the assistant. */
export interface EnvironmentChangeView {
  readonly title: string;
  /** The environment and its drive: what an Allow is bound to. */
  readonly name: string;
  readonly driveId: string;
  /** Null when the person may not make this change there, so the drive is not named. */
  readonly driveName: string | null;
  /** What allowing costs or changes, in one sentence. */
  readonly consequence: string;
  /** Why it cannot be allowed at all, or null. */
  readonly blocked: string | null;
}

/** An Allow names what the person was looking at; the server refuses it if that is not what it would do. */
export const environmentChangeClickSchema = z.discriminatedUnion('decision', [
  z.object({ decision: z.literal('deny'), conversationId: z.string().min(1).max(128) }).strict(),
  z
    .object({
      decision: z.literal('allow'),
      conversationId: z.string().min(1).max(128),
      shown: z.object({ name: z.string().min(1).max(1_024), driveId: z.string().min(1).max(128) }).strict(),
    })
    .strict(),
]);
export type EnvironmentChangeClick = z.infer<typeof environmentChangeClickSchema>;

/** The recorded outcome: the tool's result, exactly as the assistant reads it. */
export const environmentChangeOutcomeSchema = z.discriminatedUnion('outcome', [
  z.object({
    outcome: z.literal('allowed'),
    environment: z.object({ id: z.string(), label: z.string(), substrate: z.enum(['sprite', 'local']), driveId: z.string() }),
    message: z.string(),
  }),
  z.object({ outcome: z.literal('denied'), message: z.string() }),
  z.object({ outcome: z.literal('refused'), reason: z.string(), message: z.string() }),
]);
export type EnvironmentChangeOutcome = z.infer<typeof environmentChangeOutcomeSchema>;
