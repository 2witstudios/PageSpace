/**
 * A specific way an agent turn failed that the person can act on, shown in the reply itself.
 *
 * The retry shell (run-agent-with-retry.ts) writes it as a `data-turn-error` part when it gives
 * up, so it is persisted with the assistant row and shows on reload and in every open tab — the
 * stream's own `error` frame is not a part and never reaches the transcript. The part carries a
 * code, never copy: the client renders its own text for each known code and ignores anything
 * else, so nothing a server or provider wrote is ever shown raw.
 *
 * Data parts are UI-only: convertToModelMessages leaves them out of what the model sees.
 */

export const TURN_ERROR_PART_TYPE = 'data-turn-error' as const;

export type TurnErrorCode = 'context-overflow';

export interface TurnErrorData {
  code: TurnErrorCode;
}

export const TURN_ERROR_MESSAGES: Record<TurnErrorCode, string> = {
  'context-overflow':
    'This conversation is too long for the model — start a new conversation, or try again after it compacts.',
};

/** The code in a `data-turn-error` part's data, or null when it is missing or unknown. */
export function turnErrorCode(data: unknown): TurnErrorCode | null {
  if (typeof data !== 'object' || data === null) return null;
  const code = (data as { code?: unknown }).code;
  return typeof code === 'string' && Object.hasOwn(TURN_ERROR_MESSAGES, code) ? (code as TurnErrorCode) : null;
}
