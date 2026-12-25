import { isAISpendRefusal, type AIErrorCause } from './aiErrorCause';
import { PAGE_OUTDATED_MESSAGE, PAGE_OUTDATED_STATUS } from './page-outdated';

export const DEFAULT_ERROR_MESSAGES: Record<AIErrorCause['code'], string> = {
  auth: 'Authentication failed. Please refresh the page and try again.',
  out_of_credits: "You've used up your credits. More arrive with your next monthly allowance.",
  too_many_in_flight: 'Too many AI requests are running at once. Wait for one to finish, then try again.',
  daily_cap_exceeded: "You've reached your daily AI usage limit. Try again tomorrow.",
  spend_source_refused: 'The credit source for this request cannot cover it. Choose another source to continue.',
  rate_limit: 'The AI service is busy right now. Please try again in a few seconds.',
  body_too_large: 'This message is too large to send. Remove some attachments and try again.',
  queued_by_another_account: "This message wasn't sent: someone else is signed in now. Reload the page to see who.",
  client_outdated: PAGE_OUTDATED_MESSAGE,
  new_chat_unavailable: "Your message couldn't be sent just now. Nothing was charged. Try again.",
  unknown: 'Something went wrong. Please try again.',
};

export const RETRYABLE_BY_CODE: Record<AIErrorCause['code'], boolean> = {
  auth: false,
  out_of_credits: false,
  too_many_in_flight: true,
  daily_cap_exceeded: false,
  spend_source_refused: false,
  rate_limit: true,
  body_too_large: false,
  queued_by_another_account: false,
  client_outdated: false,
  new_chat_unavailable: true,
  unknown: false,
};

const KNOWN_CODES = new Set<AIErrorCause['code']>([
  'out_of_credits',
  'too_many_in_flight',
  'daily_cap_exceeded',
  'spend_source_refused',
  'queued_by_another_account',
]);

const stringField = (body: unknown, key: string): string | undefined => {
  if (typeof body !== 'object' || body === null) return undefined;
  const value = (body as Record<string, unknown>)[key];
  return typeof value === 'string' ? value : undefined;
};

export const buildErrorCause = (
  code: AIErrorCause['code'],
  httpStatus: number | null,
  serverMessage: string | undefined,
  retryable: boolean = RETRYABLE_BY_CODE[code],
): AIErrorCause => ({
  code,
  httpStatus,
  message: serverMessage ?? DEFAULT_ERROR_MESSAGES[code],
  retryable,
});

/**
 * Classifies an AI route's error response into a typed cause (epic leaf 6.5) —
 * the server already sends a machine code (`credit-gate-response.ts`), so this
 * never needs to string-sniff. Never throws: a malformed/non-object/missing
 * body always resolves to a safe 'unknown' cause with friendly copy.
 *
 * `body.message` is only ever trusted for the KNOWN_CODES branch below — that
 * shape comes exclusively from our own `credit-gate-response.ts`, a controlled,
 * backend-authored contract. Every other branch (401/429-generic/5xx/default)
 * can be fed by an arbitrary upstream provider error or infra failure, so those
 * always render the local default copy — trusting an arbitrary server-supplied
 * string there could crash rendering or leak internal error details into the UI
 * (PR 6 review, CodeRabbit).
 */
export const toErrorCause = (httpStatus: number, body: unknown): AIErrorCause => {
  const rawCode = stringField(body, 'error');

  if (rawCode && KNOWN_CODES.has(rawCode as AIErrorCause['code'])) {
    const serverMessage = stringField(body, 'message');
    const cause = buildErrorCause(rawCode as AIErrorCause['code'], httpStatus, serverMessage);
    if (cause.code !== 'spend_source_refused') return cause;
    // SPEND-4: keep which source was refused, why, and what else the person may pick
    // (credit-gate-response.ts). A malformed payload is dropped; the code still stands.
    const record = body as Record<string, unknown>;
    const refusal = { source: record.source, reason: record.refusalReason, options: record.options };
    return isAISpendRefusal(refusal) ? { ...cause, refusal } : cause;
  }

  // Local copy: the same words whether the chat is new or not.
  if (rawCode === 'new_chat_unavailable') return buildErrorCause('new_chat_unavailable', httpStatus, undefined);
  if (httpStatus === 401) return buildErrorCause('auth', httpStatus, undefined, false);
  // CHAT-4: the chat routes' typed 413 (`chat_body_too_large`) — or any 413 from a proxy in
  // front of them. Local copy, never the body: the fix is the user's (fewer attachments), and the
  // composer keeps their draft so they can make it.
  if (httpStatus === 413) return buildErrorCause('body_too_large', httpStatus, undefined, false);
  // Local copy here too: the person needs to know what to do, whatever the route said.
  if (httpStatus === PAGE_OUTDATED_STATUS) return buildErrorCause('client_outdated', httpStatus, undefined, false);
  if (httpStatus === 429) return buildErrorCause('rate_limit', httpStatus, undefined, true);
  // 5xx with no recognizable code is a transient server failure — retryable.
  if (httpStatus >= 500) return buildErrorCause('unknown', httpStatus, undefined, true);

  return buildErrorCause('unknown', httpStatus, undefined, false);
};
