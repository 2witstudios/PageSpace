/**
 * Skill router: per user turn, picks the 0–2 loadable skills most relevant to
 * what the user just asked and renders them as one "Suggested skills" line for
 * the VOLATILE turn context (prompt-assembly → buildVolatileTurnContext). Never
 * the system prompt: the suggestion changes every turn and would churn the
 * provider prefix cache.
 *
 * Why lexical, not embeddings or a small model (measured on 489 labeled real
 * user turns from the agent audit; numbers in the PR that introduced this):
 * - Quality was a wash: held-out F1 0.38 lexical vs 0.37 (3B) and 0.40 (7B)
 *   local models, and the models fire on far more no-skill turns (7B: 28%).
 * - It runs on every turn, before the first token. A model call adds a network
 *   round trip and a bill to every turn, most of which (≈90% of real turns in
 *   the agent audit) need no skill at all.
 * - On-prem has no external AI and no embedding endpoint is configured anywhere
 *   in apps/web/src/lib/ai — there is nothing to degrade to. Lexical scoring
 *   behaves identically in cloud, tenant and on-prem.
 * - The candidate set is tiny (built-ins + the viewer's commands, ≤ ~100), and
 *   every candidate carries an authored "Use when…" description written to be
 *   matched against requests. Term overlap weighted by how distinctive a term
 *   is across candidates captures most of that signal.
 *
 * OFF BY DEFAULT (opt-in: SKILL_SUGGESTIONS_ENABLED=true). Held-out
 * precision/recall is ~0.38; the decision to turn it on — or to try a small
 * hosted model for cloud with this lexical router as the on-prem fallback —
 * waits on re-running the eval once the new built-in skills land.
 *
 * Fail-open: `routeSkillSuggestions` never throws; any error yields ''.
 *
 * Pure apart from the one env read (evaluated per call, never at import).
 * Deterministic: same inputs → byte-identical output.
 */

import type { ModelMessage } from 'ai';
import { listEligibleSkills } from './skill-catalog';

/** Anything loadable with load_skill: a built-in skill or a user/drive command. */
export interface SkillCandidate {
  name: string;
  description: string;
}

export interface SkillSuggestionInput {
  /** The text of the user turn being answered. */
  userText: string;
  /** listEligibleSkills(...) + the viewer's command search entries. */
  candidates: readonly SkillCandidate[];
  /** Skills already in play this conversation (loaded or invoked) — never re-suggested. */
  exclude?: readonly string[];
  /** Defaults to MAX_SKILL_SUGGESTIONS. */
  maxSuggestions?: number;
  /**
   * The type of the page the user is looking at (location context), e.g.
   * 'CANVAS'. Short follow-ups ("remove the lists of the 6 pillars") name no
   * page type at all — the page they are on is the signal. Counts only when
   * the turn also asks for a change (an edit verb).
   */
  contextPageType?: string | null;
  /** Defaults to SKILL_SUGGESTION_MIN_SCORE; stated by the eval's threshold sweep. */
  minScore?: number;
}

/**
 * Page type → the built-in skill for working on that page type. A suggestion
 * from here still requires the skill to be an eligible candidate.
 */
export const PAGE_TYPE_SKILLS: Readonly<Record<string, string>> = {
  CANVAS: 'canvas-websites',
  SHEET: 'spreadsheets',
  TASK_LIST: 'task-management',
  DOCUMENT: 'writing-documents',
};

/** Verbs that ask for a change to the page in front of the user (stemmed). */
const EDIT_VERBS = new Set(
  (
    'add remove change replace update edit fix move rename delete insert rewrite write draft format style restyle ' +
    'duplicate create build design shorten expand tweak swap put turn adjust clean'
  )
    .split(' ')
    .map((verb) => stem(verb))
);

export const MAX_SKILL_SUGGESTIONS = 2;

/**
 * Minimum score to suggest anything. A score is the sum of the IDF-weighted
 * evidence terms a turn shares with a skill (name/hint hits weigh 4× a
 * description word). Corroboration rules in suggestSkills apply on top.
 * Tuned on the dev half of the audit eval; precision was flat across
 * thresholds 1.5–7, so this mainly trades recall against false fires.
 */
export const SKILL_SUGGESTION_MIN_SCORE = 3.5;

/** A runner-up is kept only if it scores at least this share of the winner. */
const RUNNER_UP_RATIO = 0.6;

/**
 * Turns beyond this many characters are clipped before scoring. Long pasted
 * specs and automation envelopes mention every page type in passing; the ask
 * is almost always stated up front.
 */
const USER_TEXT_SCAN_CHARS = 600;

/**
 * Curated routing hints for the code-shipped skills, keyed by trigger. Extra
 * vocabulary the description doesn't spell out (users say "website", the
 * description says CANVAS). Optional and additive: a skill without an entry
 * still routes on its name and description, so new built-ins and every user
 * command work with no change here. Kept in this module (not on the registry)
 * so registry edits never conflict with it.
 */
export const SKILL_ROUTING_HINTS: Readonly<Record<string, readonly string[]>> = {
  'canvas-websites': ['canvas', 'website', 'landing page', 'webpage', 'web page', 'html', 'css', 'homepage', 'navbar', 'hero section', 'button', 'icon', 'layout', 'ad creative', 'waitlist'],
  spreadsheets: ['spreadsheet', 'sheet', 'formula', 'budget', 'tracker', 'csv', 'column', 'cell', 'row', 'ledger', 'finances', 'conditional format'],
  'task-management': ['task list', 'todo', 'to-do', 'subtask', 'assignee', 'due date', 'kanban', 'backlog', 'create tasks', 'add tasks'],
  'writing-documents': ['document', 'doc', 'draft', 'write up', 'essay', 'article', 'blog', 'notes', 'outline', 'rewrite', 'contract', 'agreement', 'proposal', 'sow', 'script', 'formatting'],
  plan: ['make a plan', 'write a plan', 'plan out', 'implementation plan', 'break down', 'step by step'],
};

const STOPWORDS = new Set(
  (
    'a an the and or but if then else of to in on at by for with from into onto about as is are was were be been being ' +
    'it its this that these those there here i me my we our you your he she they them their what which who whom ' +
    'do does did done doing have has had having can could should would will shall may might must not no yes ' +
    'so than too very just also only any all some each every more most other such own same both few ' +
    'how when where why use used using user users ask asks asked want wants need needs make makes made ' +
    'get gets got go going like etc via per one two new up out over under again once please thanks ok okay ' +
    'page pages pagespace agent agents content work help'
  ).split(' ')
);

/** Strip a light English suffix so "tasks"/"tasking"/"tasked" meet "task". */
function stem(token: string): string {
  if (token.length > 5 && token.endsWith('ing')) return token.slice(0, -3);
  if (token.length > 4 && token.endsWith('ies')) return token.slice(0, -3) + 'y';
  if (token.length > 4 && token.endsWith('ed')) return token.slice(0, -2);
  if (token.length > 3 && token.endsWith('s') && !token.endsWith('ss')) return token.slice(0, -1);
  return token;
}

function tokenize(text: string): string[] {
  const out: string[] = [];
  for (const raw of text.toLowerCase().split(/[^a-z0-9]+/)) {
    if (raw.length < 2 || STOPWORDS.has(raw)) continue;
    out.push(stem(raw));
  }
  return out;
}

/** Phrase → stemmed bigram/unigram key, so "landing page" matches "landing pages". */
function phraseKey(phrase: string): string {
  return phrase
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean)
    .map(stem)
    .join(' ');
}

/** Unigrams + adjacent bi/trigrams of the raw (stopword-kept) token stream. */
function turnTerms(text: string): Set<string> {
  const raw = text
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean)
    .map(stem);
  const terms = new Set<string>();
  for (let i = 0; i < raw.length; i++) {
    if (raw[i].length >= 2 && !STOPWORDS.has(raw[i])) terms.add(raw[i]);
    if (i + 1 < raw.length) terms.add(`${raw[i]} ${raw[i + 1]}`);
    if (i + 2 < raw.length) terms.add(`${raw[i]} ${raw[i + 1]} ${raw[i + 2]}`);
  }
  return terms;
}

/** `/[name](builtin:name:command)` / `/[name](cmd-id)` chips → invoked names. */
const COMMAND_CHIP = /\/\[([a-z0-9][a-z0-9-]*)\]\([^)]*\)/gi;

function invokedCommandNames(text: string): string[] {
  return [...text.matchAll(COMMAND_CHIP)].map((match) => match[1].toLowerCase());
}

interface SkillProfile {
  candidate: SkillCandidate;
  /** Strong evidence: name parts and curated hints (weight 2). */
  strong: Set<string>;
  /** Weak evidence: description words (weight 1). */
  weak: Set<string>;
}

function profile(candidate: SkillCandidate): SkillProfile {
  const strong = new Set<string>();
  const nameKey = phraseKey(candidate.name.replace(/-/g, ' '));
  if (nameKey) strong.add(nameKey);
  for (const part of nameKey.split(' ')) {
    if (part.length >= 3 && !STOPWORDS.has(part)) strong.add(part);
  }
  for (const hint of SKILL_ROUTING_HINTS[candidate.name] ?? []) strong.add(phraseKey(hint));

  const weak = new Set(tokenize(candidate.description));
  for (const term of strong) weak.delete(term);
  return { candidate, strong, weak };
}

/**
 * Rank candidates for one turn. Returns at most `maxSuggestions` skills, best
 * first, each clearing SKILL_SUGGESTION_MIN_SCORE. Empty for chit-chat.
 */
export function suggestSkills(input: SkillSuggestionInput): SkillCandidate[] {
  const max = input.maxSuggestions ?? MAX_SKILL_SUGGESTIONS;
  if (max <= 0 || input.candidates.length === 0) return [];

  const invoked = invokedCommandNames(input.userText);
  const excluded = new Set([...(input.exclude ?? []), ...invoked].map((name) => name.toLowerCase()));
  const text = input.userText
    .replace(COMMAND_CHIP, ' ')
    // Markup tag names (<task-context>, <skill …>) are envelope, not request.
    .replace(/<\/?[a-z][^>]*>/gi, ' ')
    .slice(0, USER_TEXT_SCAN_CHARS);
  if (!text.trim()) return [];

  const seen = new Set<string>();
  const profiles = input.candidates
    .filter((candidate) => {
      const key = candidate.name.toLowerCase();
      if (excluded.has(key) || seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .map(profile);
  if (profiles.length === 0) return [];

  // Document frequency over the candidate set: a term every skill mentions
  // ("create", "edit") says nothing about which one fits.
  const df = new Map<string, number>();
  for (const p of profiles) {
    for (const term of new Set([...p.strong, ...p.weak])) df.set(term, (df.get(term) ?? 0) + 1);
  }
  const n = Math.max(profiles.length, 2);
  const idf = (term: string) => Math.log(1 + n / (df.get(term) ?? 1));

  const terms = turnTerms(text);
  const pageSkill = input.contextPageType ? PAGE_TYPE_SKILLS[input.contextPageType] : undefined;
  const asksForChange = [...terms].some((term) => EDIT_VERBS.has(term));
  const scored = profiles
    .map((p) => {
      let score = 0;
      let strongHits = 0;
      let phraseHit = false;
      let evidence = 0;
      for (const term of terms) {
        if (p.strong.has(term)) {
          score += 2 * idf(term);
          strongHits += 1;
          evidence += 1;
          if (term.includes(' ')) phraseHit = true;
        } else if (p.weak.has(term)) {
          score += idf(term) * 0.5;
          evidence += 1;
        }
      }
      // A lone generic word ("plan", "sheet") is not a request for the
      // playbook: demand a name/hint hit, corroborated by a second term or
      // carried by a multi-word phrase ("landing page", "task list").
      const corroborated = strongHits > 0 && (phraseHit || evidence >= 2);
      const onItsPage = asksForChange && pageSkill === p.candidate.name;
      if (onItsPage) return { candidate: p.candidate, score: score + SKILL_SUGGESTION_MIN_SCORE };
      return { candidate: p.candidate, score: corroborated ? score : 0 };
    })
    .filter((s) => s.score > 0 && s.score >= (input.minScore ?? SKILL_SUGGESTION_MIN_SCORE))
    .sort((a, b) => b.score - a.score || a.candidate.name.localeCompare(b.candidate.name));

  if (scored.length === 0) return [];
  const top = scored[0].score;
  return scored
    .filter((s, i) => i === 0 || s.score >= top * RUNNER_UP_RATIO)
    .slice(0, max)
    .map((s) => s.candidate);
}

/** The one-line volatile section. '' when there is nothing to suggest. */
export function buildSkillSuggestionPrompt(suggestions: readonly SkillCandidate[]): string {
  if (suggestions.length === 0) return '';
  const calls = suggestions.map((s) => `load_skill("${s.name}")`).join(', ');
  return `Suggested skills: ${calls} — likely relevant to this request; load before starting if the work matches.`;
}

/** Opt-in flag: on only when SKILL_SUGGESTIONS_ENABLED is exactly 'true'. */
export function isSkillSuggestionEnabled(): boolean {
  return process.env.SKILL_SUGGESTIONS_ENABLED === 'true';
}

/**
 * Skill names this conversation already loaded via load_skill, so the router
 * doesn't keep nudging toward a playbook already in context.
 */
export function loadedSkillNames(messages: readonly ModelMessage[]): string[] {
  const names: string[] = [];
  for (const message of messages) {
    if (message.role !== 'assistant' || typeof message.content === 'string') continue;
    for (const part of message.content) {
      if (part.type !== 'tool-call' || part.toolName !== 'load_skill') continue;
      const name = (part.input as { name?: unknown } | undefined)?.name;
      if (typeof name === 'string' && name) names.push(name);
    }
  }
  return names;
}

export interface RouteSkillSuggestionsInput extends SkillSuggestionInput {
  /** Stated by tests; defaults to the opt-in env flag. */
  enabled?: boolean;
}

/**
 * The call sites' entry point: gated, fail-open, never throws. Returns the
 * rendered volatile line or ''. Does nothing unless the agent has load_skill
 * (callers pass no candidates otherwise).
 */
export function routeSkillSuggestions(input: RouteSkillSuggestionsInput): string {
  try {
    if (!(input.enabled ?? isSkillSuggestionEnabled())) return '';
    return buildSkillSuggestionPrompt(suggestSkills(input));
  } catch {
    return '';
  }
}

export interface SkillSuggestionForTurnInput {
  /** The answered user message's text. */
  userText: string;
  /** Every tool name the agent can reach (pre-exposure). Gates on load_skill. */
  toolNames: readonly string[];
  /** The viewer's user/drive command catalog (only its search entries are read). */
  commandCatalog: { readonly searchEntries: readonly SkillCandidate[] };
  /**
   * The turn-start model messages, for skills already loaded. Turn-start, not
   * per step: the line must be byte-identical across every step of the turn's
   * tool loop, or it moves the last user message and breaks the prefix cache.
   */
  messages: readonly ModelMessage[];
  contextPageType?: string | null;
  /** Stated by tests; defaults to the opt-in env flag. */
  enabled?: boolean;
}

/**
 * One call per turn from each chat pipeline: builds the candidate set the
 * agent can actually load (eligible built-ins + the viewer's commands), drops
 * skills already loaded, and returns the volatile line or ''. Never throws.
 */
export function skillSuggestionForTurn(input: SkillSuggestionForTurnInput): string {
  try {
    if (!input.toolNames.includes('load_skill')) return '';
    return routeSkillSuggestions({
      userText: input.userText,
      candidates: [...listEligibleSkills(input.toolNames), ...input.commandCatalog.searchEntries],
      exclude: loadedSkillNames(input.messages),
      contextPageType: input.contextPageType,
      enabled: input.enabled,
    });
  } catch {
    return '';
  }
}
