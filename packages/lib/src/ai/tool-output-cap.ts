/**
 * Cap any tool output — object, array or string — to a serialized-size budget.
 *
 * Tool outputs are stored whole in `messages.toolResults` and replayed to the
 * model on every later turn. Nothing bounded an OBJECT output before this
 * (the model-view cap only knew strings), so one large `read_page` or sandbox
 * result could make a stored row, and every reload of it, arbitrarily large.
 *
 * How it cuts, in order, stopping as soon as the output fits:
 *  1. String leaves, largest first: every leaf longer than a shared level is
 *     cut to that level, and the level is lowered until the whole fits. Small
 *     fields (ids, titles, flags, counts) are never touched while a large leaf
 *     can still give. Each cut leaf keeps its head and ends with an in-band
 *     `[truncated: showing K of N chars]` note.
 *  2. Arrays, when cutting strings down to a readable floor is not enough
 *     (a long list of small items): every array keeps only its leading items.
 *     Each cut is recorded — `truncatedArrays: { "<path>": "showing n of N
 *     items" }` on an object, a trailing `[truncated: showing n of N items]`
 *     element on a top-level array — so a shortened list never reads as whole.
 *  3. A preview stub `{ success?, truncated, originalChars, preview }`, only
 *     when the structure alone exceeds the budget.
 *
 * The shape renderers rely on is kept: an object stays an object with the same
 * keys (plus `truncated: true` and `originalChars`, the serialized size before
 * any cap), a string stays a string, an array stays an array.
 *
 * Media is not this helper's business. Base64 image/PDF bytes (a base64
 * `data`, `imageBase64` or `base64` field beside a binary `mediaType` /
 * `mimeType`, or a well-formed `data:…;base64,` URL) are neither counted
 * against the budget nor cut, and never fill the preview stub —
 * truncated base64 is a corrupt file, not a shorter one. Their size is
 * governed by `budgetToolResultMedia` in the model view.
 *
 * Pure: never mutates its input, and returns the input itself when it already
 * fits. Capping an already-capped output at the same budget is a no-op, and a
 * tighter re-cap keeps the first `originalChars` / original length.
 */

const MEDIA_DATA_KEYS = new Set(['data', 'imageBase64', 'base64']);

/** Below this a cut string stops being worth reading; arrays give first. */
const STRING_FLOOR_CHARS = 256;

/** Longest a leaf's `\n[truncated: showing K of N chars]` note can be. */
const LEAF_NOTE_MAX_CHARS = 64;

const NOTE_PATTERN = /\n\[truncated: showing \d+ of (\d+) chars\]$/;

/** The trailing element a top-level array gets when its tail is cut. */
const ARRAY_NOTE_PATTERN = /^\[truncated: showing \d+ of (\d+) items\]$/;

/** A `truncatedArrays` value: how many items of the original a cut array kept. */
const ARRAY_CUT_PATTERN = /^showing \d+ of (\d+) items$/;

/** Most array cuts named in `truncatedArrays`; the rest are counted. */
const MAX_NAMED_ARRAY_CUTS = 10;

type Json = unknown;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * A binary media type: image (not SVG, which is text), audio, video, PDF or
 * opaque bytes. Text in any other dress (XML, JSON with parameters, JS) is
 * text, and is capped like text.
 */
function isBinaryMediaType(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  const type = value.toLowerCase().split(';')[0].trim();
  if (type === 'image/svg+xml') return false;
  return (
    type.startsWith('image/') ||
    type.startsWith('audio/') ||
    type.startsWith('video/') ||
    type === 'application/pdf' ||
    type === 'application/octet-stream'
  );
}

/** Base64 (standard or URL-safe), wrapped by line breaks at most — never spaces. */
const BASE64_BODY = /^[A-Za-z0-9+/_\-\r\n]*={0,2}[\r\n]*$/;

/**
 * Base64 verdicts for long values, by the value itself. The binary search
 * re-measures the same media leaves once per probe; V8 caches a string's hash,
 * so a hit costs nothing next to re-scanning megabytes. Bounded, and only for
 * values long enough for a scan to matter.
 */
const base64Verdicts = new Map<string, boolean>();
const CACHED_VERDICT_MIN_CHARS = 4_096;
const MAX_CACHED_VERDICTS = 256;

/**
 * The WHOLE value is base64 (one linear pass): a value with base64 at its ends
 * and anything else in the middle is text, and is capped like text.
 */
function looksBase64(value: string): boolean {
  if (value.length < CACHED_VERDICT_MIN_CHARS) return BASE64_BODY.test(value);
  const cached = base64Verdicts.get(value);
  if (cached !== undefined) return cached;
  const verdict = BASE64_BODY.test(value);
  if (base64Verdicts.size >= MAX_CACHED_VERDICTS) base64Verdicts.clear();
  base64Verdicts.set(value, verdict);
  return verdict;
}

const DATA_URL_HEADER = /^data:[a-z0-9.+-]+\/[a-z0-9.+-]+(?:;[a-z0-9.+-]+=[^;,]*)*;base64,/i;

function isDataUrl(value: string): boolean {
  if (!value.startsWith('data:')) return false;
  const header = DATA_URL_HEADER.exec(value.slice(0, 256));
  return header !== null && looksBase64(value.slice(header[0].length));
}

/**
 * Media bytes the cap leaves whole: a base64 data URL, or a base64 `data` /
 * `imageBase64` / `base64` field beside a binary `mediaType` / `mimeType`.
 */
function isMediaLeaf(holder: unknown, key: string, value: unknown): boolean {
  if (typeof value !== 'string') return false;
  if (isDataUrl(value)) return true;
  if (!MEDIA_DATA_KEYS.has(key) || !isPlainObject(holder)) return false;
  return (isBinaryMediaType(holder.mediaType) || isBinaryMediaType(holder.mimeType)) && looksBase64(value);
}

/**
 * Serialized JSON length of a tool output, with media bytes counted as empty.
 * `undefined` (no output) measures 0.
 */
export function measureToolOutputChars(output: unknown): number {
  return measure(output, statsOf(output).hasMedia);
}

function statsOf(output: unknown): TreeStats {
  return treeStats(output, undefined, '', { longestLeaf: 0, longestArray: 0, hasMedia: false });
}

function mediaBlankingReplacer(this: unknown, key: string, value: unknown): unknown {
  return isMediaLeaf(this, key, value) ? '' : value;
}

/** Serialized length; the per-node replacer only runs when the tree carries media. */
function measure(output: unknown, withMedia: boolean): number {
  const serialized = withMedia ? JSON.stringify(output, mediaBlankingReplacer) : JSON.stringify(output);
  return serialized === undefined ? 0 : serialized.length;
}

/** A previous cap's note at the end of `value`, read from its tail only. */
function noteOf(value: string): { original: number; noteLength: number } | null {
  const tail = value.slice(-LEAF_NOTE_MAX_CHARS);
  const match = NOTE_PATTERN.exec(tail);
  return match ? { original: Number(match[1]), noteLength: match[0].length } : null;
}

/** Head of `value` at most `keep` code units long, never splitting a surrogate pair. */
function headOf(value: string, keep: number): string {
  let end = Math.max(0, Math.min(keep, value.length));
  const last = value.charCodeAt(end - 1);
  if (end > 0 && end < value.length && last >= 0xd800 && last <= 0xdbff) end--;
  return value.slice(0, end);
}

function cutString(value: string, keep: number): string {
  const note = noteOf(value);
  const original = note ? note.original : value.length;
  const body = note ? value.slice(0, value.length - note.noteLength) : value;
  const head = headOf(body, keep);
  return `${head}\n[truncated: showing ${head.length} of ${original} chars]`;
}

/** One array whose tail a cut dropped, by its path in the output. */
interface ArrayCut {
  path: string;
  shown: number;
  /** Items the array had before ANY cap — kept across re-caps. */
  total: number;
}

interface CutPlan {
  /** Leaves longer than this (+ note room) are cut to it. */
  level: number;
  /** Arrays keep at most this many leading items. */
  maxItems: number;
  /** Original item counts a previous cap recorded, by path. */
  priorTotals: Map<string, number>;
  /** Filled in by the cut: every array that lost items. */
  cuts: ArrayCut[];
}

const isContainer = (value: unknown): boolean => value !== null && typeof value === 'object';

/** Paths only matter for arrays, so leaves skip building one. */
const childPath = (path: string, key: string, child: unknown) =>
  !isContainer(child) ? '' : path === '' ? key : `${path}.${key}`;
const itemPath = (path: string, index: number, item: unknown) => (isContainer(item) ? `${path}[${index}]` : '');

/**
 * `node` cut to the plan. Subtrees nothing was cut from are returned as-is, so
 * a probe allocates only along the paths it changes.
 */
function cutTree(node: Json, holder: unknown, key: string, path: string, plan: CutPlan): Json {
  if (typeof node === 'string') {
    if (node.length <= plan.level + LEAF_NOTE_MAX_CHARS || isMediaLeaf(holder, key, node)) return node;
    return cutString(node, plan.level);
  }
  if (Array.isArray(node)) {
    let items = node;
    let priorTotal = plan.priorTotals.get(path);
    let noteStripped = false;
    // A top-level array a previous cap cut ends with its note element; it is
    // re-derived below, never kept as an item.
    if (path === '' && items.length > plan.maxItems) {
      const last = items[items.length - 1];
      const note = typeof last === 'string' ? ARRAY_NOTE_PATTERN.exec(last) : null;
      if (note) {
        items = items.slice(0, -1);
        priorTotal = Number(note[1]);
        noteStripped = true;
      }
    }
    const kept = items.length > plan.maxItems ? items.slice(0, plan.maxItems) : items;
    // Stripping an earlier note is itself a cut to record: the items left are
    // still a shortened list, even when this pass drops no more of them.
    if (kept !== items || noteStripped) plan.cuts.push({ path, shown: kept.length, total: priorTotal ?? items.length });
    let changed = kept !== node;
    const out = new Array<Json>(kept.length);
    for (let i = 0; i < kept.length; i++) {
      out[i] = cutTree(kept[i], kept, String(i), itemPath(path, i, kept[i]), plan);
      if (out[i] !== kept[i]) changed = true;
    }
    return changed ? out : node;
  }
  if (isPlainObject(node)) {
    let out: Record<string, unknown> | null = null;
    for (const childKey in node) {
      const child = node[childKey];
      const cut = cutTree(child, node, childKey, childPath(path, childKey, child), plan);
      if (cut !== child && out === null) out = { ...node };
      if (out !== null) out[childKey] = cut;
    }
    return out ?? node;
  }
  return node;
}

/** The item totals a previous cap recorded in an object's `truncatedArrays`. */
function priorArrayTotals(output: unknown): Map<string, number> {
  const totals = new Map<string, number>();
  const recorded = isPlainObject(output) ? output.truncatedArrays : undefined;
  if (!isPlainObject(recorded)) return totals;
  for (const [path, value] of Object.entries(recorded)) {
    const match = typeof value === 'string' ? ARRAY_CUT_PATTERN.exec(value) : null;
    if (match) totals.set(path, Number(match[1]));
  }
  return totals;
}

/** `truncatedArrays` for an object: earlier records, updated by this cut, the first few named. */
const OVERFLOW_KEY = '…';
const OVERFLOW_PATTERN = /^(\d+) more lists shortened$/;

function describeArrayCuts(prior: unknown, cuts: ArrayCut[]): Record<string, string> {
  const entries = new Map<string, string>();
  // An earlier cap's overflow count stands for lists it did not name: read it
  // as a count, never as a list of its own.
  let priorUnnamed = 0;
  if (isPlainObject(prior)) {
    for (const [path, value] of Object.entries(prior)) {
      if (typeof value !== 'string') continue;
      if (path === OVERFLOW_KEY) {
        const match = OVERFLOW_PATTERN.exec(value);
        if (match) priorUnnamed = Number(match[1]);
        continue;
      }
      entries.set(path, value);
    }
  }
  for (const cut of cuts) entries.set(cut.path, `showing ${cut.shown} of ${cut.total} items`);
  const all = [...entries];
  const named = Object.fromEntries(all.slice(0, MAX_NAMED_ARRAY_CUTS));
  // The lists past the named few are the earlier unnamed ones, re-cut, plus
  // any new: never fewer than either count.
  const unnamed = Math.max(all.length - MAX_NAMED_ARRAY_CUTS, priorUnnamed);
  return unnamed > 0 ? { ...named, [OVERFLOW_KEY]: `${unnamed} more lists shortened` } : named;
}

interface TreeStats {
  /** Longest non-media string leaf. */
  longestLeaf: number;
  /** Longest array anywhere in the tree. */
  longestArray: number;
  hasMedia: boolean;
}

function treeStats(node: Json, holder: unknown, key: string, stats: TreeStats): TreeStats {
  if (typeof node === 'string') {
    if (isMediaLeaf(holder, key, node)) stats.hasMedia = true;
    else if (node.length > stats.longestLeaf) stats.longestLeaf = node.length;
  } else if (Array.isArray(node)) {
    if (node.length > stats.longestArray) stats.longestArray = node.length;
    for (let i = 0; i < node.length; i++) treeStats(node[i], node, String(i), stats);
  } else if (isPlainObject(node)) {
    for (const childKey in node) treeStats(node[childKey], node, childKey, stats);
  }
  return stats;
}

/** Largest integer in [lo, hi] for which `fits` holds, assuming it is monotone (true below some point). */
function largestFitting(lo: number, hi: number, fits: (n: number) => boolean): number | null {
  if (!fits(lo)) return null;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (fits(mid)) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

function capString(output: string, budgetChars: number): string {
  // A string's serialized size is its JSON length, so search the kept head
  // length. A head longer than the budget can never fit, which bounds the search.
  const keep = largestFitting(0, Math.min(output.length, budgetChars), (k) =>
    measure(cutString(output, k), isDataUrl(output)) <= budgetChars,
  );
  return cutString(output, keep ?? 0);
}

export function capToolOutput(output: unknown, budgetChars: number): unknown {
  const stats = statsOf(output);
  const withMedia = stats.hasMedia;
  const originalChars = measure(output, withMedia);
  if (originalChars <= budgetChars) return output;

  if (typeof output === 'string') return capString(output, budgetChars);
  if (!Array.isArray(output) && !isPlainObject(output)) return output;

  const isObject = isPlainObject(output);
  const priorOriginal = isObject && typeof output.originalChars === 'number' ? output.originalChars : 0;
  const reportedOriginal = Math.max(originalChars, priorOriginal);

  const priorTotals = priorArrayTotals(output);

  // An object says it was cut at the top (`truncated`, `originalChars`) and
  // names each shortened array in `truncatedArrays`, so a cut list never reads
  // as the whole list and no array gains a foreign element. A top-level array
  // has nowhere else to say it: it gets one trailing note element.
  const mark = (tree: Json, cuts: ArrayCut[]): Json => {
    if (isPlainObject(tree)) {
      return {
        ...tree,
        truncated: true,
        originalChars: reportedOriginal,
        ...(cuts.length > 0 ? { truncatedArrays: describeArrayCuts(tree.truncatedArrays, cuts) } : {}),
      };
    }
    if (Array.isArray(tree)) {
      const top = cuts.find((cut) => cut.path === '');
      if (top) return [...tree, `[truncated: showing ${top.shown} of ${top.total} items]`];
    }
    return tree;
  };
  const build = (level: number, maxItems: number): Json => {
    const plan: CutPlan = { level, maxItems, priorTotals, cuts: [] };
    return mark(cutTree(output, undefined, '', '', plan), plan.cuts);
  };
  const fits = (tree: Json) => measure(tree, withMedia) <= budgetChars;

  // Nothing longer than the budget survives a fitting cut, so the searches
  // start there rather than at the input's own (possibly huge) extent.
  const maxLeaf = Math.min(stats.longestLeaf, budgetChars);
  const maxArray = Math.min(stats.longestArray, budgetChars);

  // 1. String leaves, largest first, down to a readable floor.
  const floor = Math.min(STRING_FLOOR_CHARS, maxLeaf);
  const level = largestFitting(floor, maxLeaf, (l) => fits(build(l, maxArray)));
  if (level !== null) return build(level, maxArray);

  // 2. Arrays give their trailing items, strings held at the floor.
  const items = largestFitting(0, maxArray, (n) => fits(build(floor, n)));
  if (items !== null) return build(floor, items);

  // 2b. Strings below the floor too, arrays emptied as a last structured attempt.
  const deepLevel = largestFitting(0, floor, (l) => fits(build(l, 0)));
  if (deepLevel !== null) return build(deepLevel, 0);

  // 3. Structure alone is over budget: a preview stub.
  const stubBase: Record<string, unknown> = {
    ...(isObject && typeof output.success === 'boolean' ? { success: output.success } : {}),
    truncated: true,
    originalChars: reportedOriginal,
    preview: '',
  };
  const serialized = (withMedia ? JSON.stringify(output, mediaBlankingReplacer) : JSON.stringify(output)) ?? '';
  const room = largestFitting(0, Math.min(serialized.length, budgetChars), (n) =>
    measure({ ...stubBase, preview: headOf(serialized, n) }, false) <= budgetChars,
  );
  return { ...stubBase, preview: headOf(serialized, room ?? 0) };
}
