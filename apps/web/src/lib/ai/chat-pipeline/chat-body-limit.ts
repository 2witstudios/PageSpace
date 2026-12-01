/**
 * THE ONE CHAT REQUEST BODY LIMIT — read by `next.config.ts` (the middleware body clone), the
 * chat entry (`handle-chat-turn.ts`) and `POST /api/internal/agent-dispatch`.
 *
 * Deliberately a leaf module with NO imports: `next.config.ts` loads it while the config itself
 * is being evaluated, before any app code, path alias or workspace package can resolve.
 *
 * WHY THESE MUST AGREE. Next 15 clones every request body that middleware could see, and cuts
 * the clone at `experimental.middlewareClientMaxBodySize` (10MB when unset) — and the route then
 * reads the CUT stream. Ours never reads the body in middleware, but the clone happens anyway. So
 * with the route allowing 25MB and middleware silently allowing 10MB, a 10–25MB chat body passed
 * every check and arrived as invalid JSON: "Unterminated string in JSON", a generic 500, and a
 * conversation that could never accept another message. One number makes "too big" mean the
 * same thing at every layer, and a body over it is refused before it is read.
 *
 * WHY 32MB. A turn no longer carries history (CHAT-1), so the remaining large body is one new
 * user message with inline attachments: up to 5 images × 4MB, base64-encoded (×4/3 ≈ 27MB),
 * plus JSON overhead. Uploading attachments at send time and referencing them by key is what
 * would let this drop to ~1MB; that is filed separately.
 */
export const CHAT_MAX_BODY_BYTES = 32 * 1024 * 1024;

/**
 * The 413 body's machine code. The client maps it (`toErrorCause`) to "message too large —
 * remove attachments" and keeps the composer's draft.
 */
export const CHAT_BODY_TOO_LARGE_CODE = 'chat_body_too_large';

/** The 413 body both the chat entry and the agent-dispatch hop answer. */
export const CHAT_BODY_TOO_LARGE_BODY = {
  error: `Request body too large (max ${CHAT_MAX_BODY_BYTES / (1024 * 1024)}MB)`,
  code: CHAT_BODY_TOO_LARGE_CODE,
} as const;
