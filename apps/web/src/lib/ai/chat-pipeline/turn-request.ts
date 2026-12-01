/**
 * THE TURN A CHAT REQUEST ASKS FOR — one schema, two accepted wire shapes, one `TurnIntent`.
 *
 * ── WHY THIS EXISTS ───────────────────────────────────────────────────────────────────────
 *
 * Both chat strategies were already database-first: they load history from `messages` and
 * read the request's `messages[]` for exactly one thing, its LAST element (the new user
 * message, or on an ask_user resume the client-patched assistant message carrying the
 * answers). The client nonetheless re-sent every settled message on every POST. A tool-heavy
 * conversation crossed Next's 10MB middleware body clone, the route received a truncated
 * stream, `request.json()` threw "Unterminated string in JSON", and every follow-up failed the
 * same way — the conversation was dead for good, because its history only ever grew.
 *
 * The fix is to name the turn rather than ship the transcript:
 *
 *   turn: { kind: 'user_message' } + messages: [message]                    — a new message
 *   turn: { kind: 'tool_answer', assistantMessageId, results: [{ toolCallId, output }] }
 *                                                                          — ask_user answers
 *   turn: { kind: 'regenerate', userMessageId }                            — re-answer a message
 *
 * ── THE WIRE CONTRACT IS FROZEN, SO THIS IS ADDITIVE ──────────────────────────────────────
 *
 * `docs/2.0-architecture/agent-sessions.md` §3b: both URLs keep their body contract. So the
 * legacy `messages[]` body is accepted indefinitely and normalised by the same last-message
 * rule the strategies always applied — last = user → `user_message`; last = assistant →
 * `tool_answer` via `extractClientAskUserResults`. Old tabs, imago's `agent-turn.ts` and the
 * internal agent-dispatch hop all keep working unchanged.
 *
 * When a body carries BOTH (a new client also sends `messages: [<the intent's one message>]`
 * during a rolling deploy, so an old server pod accepts it), `turn` wins.
 *
 * ── ONLY THE LAST ELEMENT IS READ ─────────────────────────────────────────────────────────
 *
 * A legacy array is never validated element by element: the strategies never looked past its
 * end, and validating 500 messages would make a long conversation's body a liability all over
 * again. Only the element that decides the turn is parsed.
 */

import { z } from 'zod';
import type { UIMessage } from 'ai';
import { extractClientAskUserResults, type ClientAskUserResult } from '@/lib/ai/shared/ask-user-client';
import { SAFE_ID_PATTERN } from '@/lib/ai/streams/resolveMessageId';

/** What a chat turn is, whichever wire shape named it. The strategies read this and nothing else. */
export type TurnIntent =
  | { kind: 'user_message'; message: UIMessage }
  | { kind: 'tool_answer'; assistantMessageId: string; results: ClientAskUserResult[] }
  | { kind: 'regenerate'; userMessageId: string };

export type TurnIntentResolution =
  | { ok: true; intent: TurnIntent; source: 'turn' | 'legacy' }
  | { ok: false; error: string };

/** The NEW user message a turn carries. Only a `user_message` turn has one. */
export const newUserMessageOf = (intent: TurnIntent): UIMessage | undefined =>
  intent.kind === 'user_message' ? intent.message : undefined;

/**
 * A persisted message id as the server will look it up. Same shape `resolveMessageId` accepts
 * for a client-minted id — bounded, URL-path safe — because these ids name rows the server
 * reads and writes, never ones it mints.
 */
const messageIdSchema = z.string().regex(SAFE_ID_PATTERN, 'invalid message id');

/**
 * A user message as the strategies consume it: `parts` is what `extractMessageContent`, the
 * image validation and the save all read. Everything else rides through untouched (loose) —
 * the save strips any claimed author and the id goes through `resolveMessageId`.
 */
const userMessageSchema = z.looseObject({
  id: z.string().optional(),
  role: z.literal('user'),
  parts: z.array(z.looseObject({ type: z.string() })),
});

const toolAnswerResultSchema = z
  .looseObject({ toolCallId: z.string().min(1), output: z.unknown() })
  // `z.unknown()` admits an absent key; an answer with no output is not an answer.
  .refine((result) => result.output !== undefined, { message: 'a tool answer needs an output' })
  .transform(({ toolCallId, output }): ClientAskUserResult => ({ toolCallId, output }));

const turnSchema = z.discriminatedUnion('kind', [
  // `message` may be left to `messages[last]`: the client sends it there ONCE, in the array an
  // old server pod also reads, rather than twice — inline base64 attachments would otherwise
  // double the body and halve the room under the 32MB limit.
  z.object({ kind: z.literal('user_message'), message: userMessageSchema.optional() }),
  z.object({
    kind: z.literal('tool_answer'),
    assistantMessageId: messageIdSchema,
    results: z.array(toolAnswerResultSchema).min(1),
  }),
  z.object({ kind: z.literal('regenerate'), userMessageId: messageIdSchema }),
]);

/** The legacy array's deciding element: a role, and an id when it names a persisted row. */
const legacyLastMessageSchema = z.discriminatedUnion('role', [
  userMessageSchema,
  z.looseObject({ id: messageIdSchema, role: z.literal('assistant'), parts: z.array(z.unknown()).optional() }),
]);

/** The body, with `messages` deliberately left unvalidated past its length — see the docblock. */
const turnRequestBodySchema = z.looseObject({
  turn: z.unknown().optional(),
  messages: z.array(z.unknown()).optional(),
});

const describe = (error: z.ZodError): string =>
  error.issues.map((issue) => (issue.path.length ? `${issue.path.join('.')}: ${issue.message}` : issue.message)).join('; ');

/**
 * Resolve the turn a parsed chat body asks for. Never throws: an unusable body is an
 * `ok: false` the entry answers with a 400 "invalid turn".
 */
export function resolveTurnIntent(body: unknown): TurnIntentResolution {
  const parsedBody = turnRequestBodySchema.safeParse(body);
  if (!parsedBody.success) return { ok: false, error: describe(parsedBody.error) };
  const { turn, messages } = parsedBody.data;

  if (turn !== undefined) {
    const parsedTurn = turnSchema.safeParse(turn);
    if (!parsedTurn.success) return { ok: false, error: `turn: ${describe(parsedTurn.error)}` };
    const value = parsedTurn.data;
    if (value.kind !== 'user_message') return { ok: true, source: 'turn', intent: value };
    if (value.message) {
      return { ok: true, source: 'turn', intent: { kind: 'user_message', message: value.message as UIMessage } };
    }
    const carried = userMessageSchema.safeParse(messages?.[messages.length - 1]);
    if (!carried.success) return { ok: false, error: `turn: a user_message needs its message: ${describe(carried.error)}` };
    return { ok: true, source: 'turn', intent: { kind: 'user_message', message: carried.data as UIMessage } };
  }

  if (!messages || messages.length === 0) {
    return { ok: false, error: 'a turn or a non-empty messages array is required' };
  }

  const parsedLast = legacyLastMessageSchema.safeParse(messages[messages.length - 1]);
  if (!parsedLast.success) return { ok: false, error: `messages[last]: ${describe(parsedLast.error)}` };
  const last = parsedLast.data;

  if (last.role === 'user') {
    return { ok: true, source: 'legacy', intent: { kind: 'user_message', message: last as UIMessage } };
  }
  // A trailing assistant is an ask_user resume: the answers ride on its pausing parts. One
  // with none is kept as an empty resume rather than refused — the strategy ran the turn
  // anyway before this schema existed, and legacy callers must see no change.
  return {
    ok: true,
    source: 'legacy',
    intent: {
      kind: 'tool_answer',
      assistantMessageId: last.id,
      results: extractClientAskUserResults(last as UIMessage),
    },
  };
}
