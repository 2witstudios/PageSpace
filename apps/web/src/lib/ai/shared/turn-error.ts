/**
 * A specific way an agent turn failed that the person can act on, shown in the reply itself.
 *
 * The retry shell (run-agent-with-retry.ts) writes it as a `data-turn-error` part when it gives
 * up, so it is persisted with the assistant row and shows on reload and in every open tab — the
 * stream's own `error` frame is not a part and never reaches the transcript. The part carries a
 * code (and facts about it), never copy: the client renders its own text for each known code and
 * ignores anything else, so nothing a server or provider wrote is ever shown raw.
 *
 * Data parts are UI-only: convertToModelMessages leaves them out of what the model sees.
 */

export const TURN_ERROR_PART_TYPE = 'data-turn-error' as const;

export type TurnErrorData =
  | {
      code: 'context-overflow';
      /**
       * Whether a compaction of the conversation started (CHAT-7). Only then is "try again after it
       * compacts" true: a single long turn has nothing earlier to summarise.
       */
      compacting: boolean;
    }
  | { code: 'provider-error' }
  | { code: 'empty-response' }
  | { code: StoppedEarlyReason };

/**
 * The turn was cut short rather than failed (#3317): it used its last step, or it halted on tool
 * calls the loop could not carry on from. What it did stands, so the person can just continue it.
 */
export type StoppedEarlyReason = 'step-budget' | 'tool-calls-no-finish';

export const isStoppedEarlyReason = (reason: unknown): reason is StoppedEarlyReason =>
  reason === 'step-budget' || reason === 'tool-calls-no-finish';

/** The copy for a turn error, chosen from its facts. */
export function turnErrorMessage(data: TurnErrorData): string {
  switch (data.code) {
    case 'context-overflow':
      return data.compacting
        ? 'This conversation is too long for the model — start a new conversation, or try again after it compacts.'
        : 'This conversation is too long for the model — start a new conversation, or try again with a shorter request.';
    case 'provider-error':
      return 'The assistant could not complete its response. Please try again.';
    case 'empty-response':
      return 'The model stopped without writing a reply. Please try again.';
    case 'step-budget':
      return 'Stopped at step limit';
    case 'tool-calls-no-finish':
      return 'Stopped before finishing';
  }
}

/** A `data-turn-error` part's data, or null when it is missing, malformed or of an unknown code. */
export function parseTurnError(data: unknown): TurnErrorData | null {
  if (typeof data !== 'object' || data === null) return null;
  const { code, compacting } = data as { code?: unknown; compacting?: unknown };
  if (code === 'context-overflow') {
    return { code, compacting: compacting === true };
  }
  if (code === 'provider-error' || code === 'empty-response' || isStoppedEarlyReason(code)) {
    return { code };
  }
  return null;
}
