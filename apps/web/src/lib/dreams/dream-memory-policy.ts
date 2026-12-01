/**
 * The policy a dream's Agent Memory rewrite must meet (SLP-3.3). Pure.
 *
 * The model proposes the consolidated memory as sections of short entries;
 * this module decides what is written:
 *
 *   - **Grounded only.** An entry is kept only when its content words come
 *     from the dream's inputs (the current memory, the conversations, the
 *     activity) and every identifier or number in it appears there verbatim.
 *     The prompt tells the model never to add a fact absent from the inputs;
 *     this is the check that does not depend on it listening.
 *   - **Merged and deduped.** Entries repeated within or across sections are
 *     written once.
 *   - **Within the cap.** The model orders entries most important first; the
 *     lowest-priority ones are pruned until the page fits the ~2k-token cap a
 *     turn injects (`AGENT_MEMORY_TOKEN_CAP`), so nothing is cut mid-entry by the
 *     injection-time truncation.
 */

import { estimateTokens } from '@pagespace/lib/monitoring/ai-context-calculator';

/**
 * The Agent Memory budget, in estimated tokens: what a turn injects at most (`agent-memory.ts`), and so what a
 * dream's rewrite must fit.
 */
export const AGENT_MEMORY_TOKEN_CAP = 2000;

/** Share of an entry's content words that must appear in the inputs. */
const MIN_GROUNDED_SHARE = 0.6;

const STOPWORDS = new Set([
  'about', 'also', 'been', 'being', 'both', 'could', 'does', 'each', 'from', 'have', 'into', 'just', 'like', 'more',
  'most', 'must', 'only', 'other', 'over', 'same', 'should', 'some', 'such', 'than', 'that', 'their', 'them', 'then',
  'there', 'these', 'they', 'this', 'those', 'very', 'were', 'what', 'when', 'where', 'which', 'while', 'will', 'with',
  'would', 'your', 'yours', 'always', 'never', 'user', 'agent',
  // The verbs a follow-up is phrased with ("Check whether…"): instructions, not facts.
  'check', 'whether', 'follow', 'confirm', 'remind', 'still', 'done', 'review', 'update', 'tomorrow', 'morning',
]);

function words(text: string): string[] {
  return text.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);
}

/** A token carrying a digit names something exact (an id, a date, an amount): it must appear verbatim. */
function isExactToken(word: string): boolean {
  return word.length >= 3 && /\d/.test(word);
}

function stem(word: string): string {
  return word.replace(/(ing|ed|es|s)$/u, '').slice(0, 6);
}

interface Corpus {
  exact: Set<string>;
  stems: Set<string>;
}

function corpusOf(text: string): Corpus {
  const all = words(text);
  return { exact: new Set(all), stems: new Set(all.map(stem)) };
}

function groundedIn(line: string, corpus: Corpus): boolean {
  const tokens = words(line);
  const exact = tokens.filter(isExactToken);
  if (exact.some((token) => !corpus.exact.has(token))) return false;
  const content = tokens.filter((token) => !isExactToken(token) && token.length >= 4 && !STOPWORDS.has(token));
  if (content.length === 0) return exact.length > 0;
  const present = content.filter((token) => corpus.exact.has(token) || corpus.stems.has(stem(token))).length;
  return present / content.length >= MIN_GROUNDED_SHARE;
}

/** Whether `line` states only what `inputs` contains (see the module comment). */
export function isGrounded(line: string, inputs: string): boolean {
  return groundedIn(line, corpusOf(inputs));
}

/** Split `lines` into those grounded in `inputs` and those that are not, each in order. */
export function groundLines(lines: readonly string[], inputs: string): { kept: string[]; dropped: string[] } {
  const corpus = corpusOf(inputs);
  const kept: string[] = [];
  const dropped: string[] = [];
  for (const line of lines) (groundedIn(line, corpus) ? kept : dropped).push(line);
  return { kept, dropped };
}

export interface MemorySection {
  heading: string;
  entries: readonly string[];
}

export interface ConsolidatedMemory {
  /** The page body, markdown; empty when no entry survived. */
  markdown: string;
  entryCount: number;
  duplicatesRemoved: number;
  /** Entries refused for stating something absent from the inputs. */
  ungrounded: string[];
  /** Entries pruned to fit the cap. */
  prunedForCap: number;
}

function normalizeEntry(entry: string): string {
  return words(entry).join(' ');
}

function cleanEntry(entry: string): string {
  return entry.replace(/^[\s*\-•]+/u, '').replace(/\s+/gu, ' ').trim();
}

function renderSections(sections: readonly { heading: string; entries: string[] }[]): string {
  return sections
    .filter((section) => section.entries.length > 0)
    .map((section) => [`## ${section.heading}`, '', ...section.entries.map((entry) => `- ${entry}`)].join('\n'))
    .join('\n\n');
}

/**
 * The Agent Memory page a dream writes: `sections` grounded in `inputs`,
 * deduped, and pruned from the end to fit `tokenCap`.
 */
export function buildConsolidatedMemory(
  sections: readonly MemorySection[],
  inputs: string,
  tokenCap: number = AGENT_MEMORY_TOKEN_CAP,
): ConsolidatedMemory {
  const corpus = corpusOf(inputs);
  const seen = new Set<string>();
  const ungrounded: string[] = [];
  let duplicatesRemoved = 0;

  const grounded = sections.map((section) => {
    const entries: string[] = [];
    for (const raw of section.entries) {
      const entry = cleanEntry(raw);
      if (!entry) continue;
      const key = normalizeEntry(entry);
      if (seen.has(key)) {
        duplicatesRemoved++;
        continue;
      }
      if (!groundedIn(entry, corpus)) {
        ungrounded.push(entry);
        continue;
      }
      seen.add(key);
      entries.push(entry);
    }
    return { heading: cleanEntry(section.heading) || 'Notes', entries };
  });

  // Fill in priority order (sections, then entries, as the model ordered them) until the next entry would not fit.
  const kept = grounded.map((section) => ({ heading: section.heading, entries: [] as string[] }));
  const total = grounded.reduce((sum, section) => sum + section.entries.length, 0);
  let entryCount = 0;
  let full = false;
  for (let s = 0; s < grounded.length && !full; s++) {
    for (const entry of grounded[s].entries) {
      kept[s].entries.push(entry);
      if (estimateTokens(renderSections(kept)) > tokenCap) {
        kept[s].entries.pop();
        full = true;
        break;
      }
      entryCount++;
    }
  }

  return {
    markdown: renderSections(kept),
    entryCount,
    duplicatesRemoved,
    ungrounded,
    prunedForCap: total - entryCount,
  };
}

function escapeHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function inline(text: string): string {
  return escapeHtml(text)
    .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
    .replace(/(^|[^*])_(.+?)_(?!\w)/g, '$1<em>$2</em>');
}

/**
 * The small markdown subset dreams write (headings, bullets, paragraphs, a
 * rule, **bold** and _italic_), as HTML — for an existing page in the
 * rich-text (`html`) content mode. Everything else is escaped.
 */
export function markdownToHtml(markdown: string): string {
  const out: string[] = [];
  let list: string[] = [];
  const flush = () => {
    if (list.length > 0) out.push(`<ul>${list.map((item) => `<li>${inline(item)}</li>`).join('')}</ul>`);
    list = [];
  };
  for (const raw of markdown.split('\n')) {
    const line = raw.trim();
    const bullet = /^[-*]\s+(.*)$/.exec(line);
    if (bullet) {
      list.push(bullet[1]);
      continue;
    }
    flush();
    if (!line) continue;
    const heading = /^(#{1,3})\s+(.*)$/.exec(line);
    if (heading) out.push(`<h${heading[1].length}>${inline(heading[2])}</h${heading[1].length}>`);
    else if (/^-{3,}$/.test(line)) out.push('<hr>');
    else out.push(`<p>${inline(line)}</p>`);
  }
  flush();
  return out.join('');
}
