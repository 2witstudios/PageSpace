/**
 * `ToolResultOutput` is derived from `ai`'s own public `Tool` type rather than
 * imported by name from `@ai-sdk/provider-utils`, which only reaches this
 * package transitively — same reasoning as `read-page-vision-output.ts`.
 */
import type { Tool } from 'ai';
import { capMarkerForProjection, isCapMarkerKey } from './model-output-cap-marker';

type ToolModelOutputFn = NonNullable<Tool['toModelOutput']>;
type ToolResultOutput = Awaited<ReturnType<ToolModelOutputFn>>;

/**
 * Keys carrying copied BYTES: the compact `diff` the renderer draws (CHAT-5),
 * and the full `oldContent`/`newContent` that rows written before it stored.
 * Stripped before the result reaches the model.
 */
const BYTE_CARRYING_KEYS = ['diff', 'oldContent', 'newContent'] as const;

/**
 * Strip the copied bytes out of a `copy_content` result before the model sees it.
 *
 * Without this the tool is a PESSIMIZATION, not an optimization. Its whole
 * reason to exist is that the model never spends output tokens on content it
 * already has; echoing that content back as tool output just moves the same
 * bytes to the input side of the ledger, and a large copy would be clipped by
 * the per-step result cap on its way through anyway.
 *
 * A compact diff still rides on the PERSISTED result, because RichDiffRenderer
 * draws the diff a human reviews from it. Only the
 * model-facing projection is reduced — to counts and identity, which is all an
 * agent needs to decide what to do next.
 *
 * Mirrors `toModelOutputForReadPage`. `copy-content-model-output.test.ts` pins
 * BOTH halves: that this function strips, and that the tool actually wires it
 * up — deleting the `toModelOutput:` line used to leave every test green.
 */
export function toModelOutputForCopyContent(output: unknown): ToolResultOutput {
  if (output === null || typeof output !== 'object') {
    return { type: 'json', value: output } as unknown as ToolResultOutput;
  }

  const lean: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(output as Record<string, unknown>)) {
    if ((BYTE_CARRYING_KEYS as readonly string[]).includes(key)) continue;
    if (isCapMarkerKey(key)) continue;
    lean[key] = value;
  }

  Object.assign(lean, capMarkerForProjection(output as Record<string, unknown>, BYTE_CARRYING_KEYS));

  return { type: 'json', value: lean } as unknown as ToolResultOutput;
}
