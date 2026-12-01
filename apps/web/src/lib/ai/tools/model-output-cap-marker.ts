/**
 * The cap marker for a model-facing projection that drops fields.
 *
 * The history cap (`capToolOutput`, via capToolResultSize) measures the STORED
 * result, then `toModelOutput` drops its bulky fields (a page edit's `diff`).
 * A result capped only because of a dropped field must not tell the model that
 * what it reads was cut. So `truncated` / `originalChars` are dropped, and
 * `truncatedArrays` keeps only the arrays the model still sees. A string the
 * cap cut that the model does see keeps its own in-band
 * `[truncated: showing K of N chars]` note, so nothing cut goes unmarked.
 */

const CAP_MARKER_KEYS = new Set(['truncated', 'originalChars', 'truncatedArrays']);

export function isCapMarkerKey(key: string): boolean {
  return CAP_MARKER_KEYS.has(key);
}

const underDroppedKey = (path: string, droppedKeys: readonly string[]) =>
  droppedKeys.some((key) => path === key || path.startsWith(`${key}.`) || path.startsWith(`${key}[`));

/** The marker fields to keep on a projection that drops `droppedKeys`, if any. */
export function capMarkerForProjection(
  output: Record<string, unknown>,
  droppedKeys: readonly string[],
): Record<string, unknown> {
  const arrays = output.truncatedArrays;
  if (arrays === null || typeof arrays !== 'object' || Array.isArray(arrays)) return {};
  const visible = Object.entries(arrays as Record<string, unknown>).filter(
    ([path]) => !underDroppedKey(path, droppedKeys),
  );
  return visible.length > 0 ? { truncated: true, truncatedArrays: Object.fromEntries(visible) } : {};
}
