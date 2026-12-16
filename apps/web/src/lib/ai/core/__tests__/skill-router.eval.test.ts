/**
 * Regression eval for the skill router.
 *
 * The real eval (reported in the PR) ran on 489 labeled user turns from the
 * 556-conversation agent audit; those transcripts hold private user and client
 * content, so they never enter the repo. This fixture paraphrases the same
 * shapes, anonymized and in roughly the same mix: mostly turns that need NO
 * skill (chit-chat, follow-ups, code work, agent-to-agent envelopes), plus
 * plain requests per skill and short follow-ups that only the page the user is
 * on can route.
 *
 * It guards against regressions in either direction (a change that makes the
 * router noisy, or one that stops it firing) — not a quality claim. Floors sit
 * below what the router measures here so a tweak that trades a little recall
 * for precision still passes; a change that tanks either fails.
 */
import { describe, it, expect } from 'vitest';
import { BUILTIN_SKILLS } from '@pagespace/lib/commands/command-core';
import { STARTER_SKILLS } from '@pagespace/lib/commands/starter-skills';
import { suggestSkills, type SkillCandidate } from '../skill-router';

const CANDIDATES: SkillCandidate[] = [
  ...BUILTIN_SKILLS.map((s) => ({ name: s.trigger, description: s.description })),
  ...STARTER_SKILLS.map((s) => ({ name: s.trigger, description: s.description })),
];

interface EvalCase {
  text: string;
  gold: string[];
  page?: string;
}

const CASES: EvalCase[] = [
  // ── No skill: chit-chat, questions, follow-ups ──────────────────────────
  { text: 'hi', gold: [] },
  { text: 'you finish?', gold: [] },
  { text: 'keep going', gold: [] },
  { text: 'hmm', gold: [] },
  { text: 'i updated the token, try again', gold: [] },
  { text: 'what do you think about this approach?', gold: [] },
  { text: 'What environments do you have access to right now?', gold: [] },
  { text: 'can you see pages in the drive, can you edit things?', gold: [] },
  { text: 'that is not what i asked you', gold: [] },
  { text: 'So is this something I should build into the product?', gold: [] },
  { text: 'do me a favor and remove all of the old debate agent sessions', gold: [] },
  { text: 'look up the latest postgres hosting options and compare pricing', gold: [] },
  // ── No skill: code work and agent-to-agent envelopes ────────────────────
  { text: 'Fix the failing CI check on the open PR and push the branch.', gold: [] },
  { text: 'Investigate only; do not modify code. Find why the sidebar flickers on reload.', gold: [] },
  { text: 'Resume your work. The transport failure was per-turn, so bash and git should work again.', gold: [] },
  { text: 'Context: PR #12 review verdict: PASS WITH NOTES. Branch: feature/auth. 0 blocking issues.', gold: [] },
  { text: '[Scheduled wakeup] You scheduled this check-in for yourself. Check whether the build finished.', gold: [] },
  { text: '<task-context> Title: Feature flags module Description: add the flag tables and a migration </task-context>', gold: [] },
  { text: 'give me a loop prompt I can paste to any agent with an open PR until all comments are resolved', gold: [] },
  { text: 'Execute the plan documented in the Plans folder and open one PR.', gold: [] },
  // ── canvas-websites ────────────────────────────────────────────────────
  { text: 'Build a landing page for the bakery with a contact form', gold: ['canvas-websites'] },
  { text: 'make a second website but the website should use blues that match the app', gold: ['canvas-websites'] },
  { text: 'Update the user-facing documentation canvas for the merged change.', gold: ['canvas-websites'] },
  { text: 'publish my portfolio site so people can see it', gold: ['canvas-websites'] },
  { text: 'replace the edit icon with a smaller icon in each of the six rectangles', gold: ['canvas-websites'], page: 'CANVAS' },
  { text: 'remove the quick journal section and the redundant buttons', gold: ['canvas-websites'], page: 'CANVAS' },
  // ── spreadsheets ───────────────────────────────────────────────────────
  { text: 'Make a budget spreadsheet with monthly totals', gold: ['spreadsheets'] },
  { text: 'add a column for the due amount and a formula that sums it', gold: ['spreadsheets'] },
  { text: 'Add the new $20/month subscription to the finances sheet', gold: ['spreadsheets'] },
  { text: 'format this tracker so the header row is bold and currency columns line up', gold: ['spreadsheets'] },
  // ── task-management ────────────────────────────────────────────────────
  { text: 'create tasks in the project drive for each of these items', gold: ['task-management'] },
  { text: 'add these to my todo list and assign the first two to Sam', gold: ['task-management'] },
  { text: 'break this into subtasks with due dates', gold: ['task-management'] },
  // ── writing-documents ──────────────────────────────────────────────────
  { text: 'I need to write a blog about the new panes UI', gold: ['writing-documents'] },
  { text: 'draft the contract amendment with termination clauses and an IP section', gold: ['writing-documents'] },
  { text: 'There are a few formatting issues in the SOW document', gold: ['writing-documents'] },
  { text: 'create it as a doc', gold: ['writing-documents'] },
  { text: 'add places to sign at the bottom', gold: ['writing-documents'], page: 'DOCUMENT' },
  // ── plan ───────────────────────────────────────────────────────────────
  { text: 'make a plan for migrating our auth before changing anything', gold: ['plan'] },
  { text: 'write an implementation plan and task pages for this redesign', gold: ['plan', 'task-management'] },
];

/** Measured on this fixture when written; floors leave headroom below. */
const PRECISION_FLOOR = 0.6;
const RECALL_FLOOR = 0.55;
const FALSE_FIRE_CEILING = 0.2;

describe('skill router regression eval', () => {
  it('holds precision, recall and false-fire rate on the anonymized fixture', () => {
    let tp = 0;
    let fp = 0;
    let fn = 0;
    let unlabeled = 0;
    let falseFires = 0;
    const misses: string[] = [];

    for (const c of CASES) {
      const pred = suggestSkills({ userText: c.text, candidates: CANDIDATES, contextPageType: c.page }).map((s) => s.name);
      for (const p of pred) {
        if (c.gold.includes(p)) tp += 1;
        else {
          fp += 1;
          misses.push(`FP ${p}: ${c.text}`);
        }
      }
      for (const g of c.gold) {
        if (!pred.includes(g)) {
          fn += 1;
          misses.push(`FN ${g}: ${c.text}`);
        }
      }
      if (c.gold.length === 0) {
        unlabeled += 1;
        if (pred.length > 0) falseFires += 1;
      }
    }

    const precision = tp / (tp + fp);
    const recall = tp / (tp + fn);
    const falseFireRate = falseFires / unlabeled;
    const report = `P=${precision.toFixed(2)} R=${recall.toFixed(2)} falseFire=${falseFireRate.toFixed(2)}\n${misses.join('\n')}`;

    expect(precision, report).toBeGreaterThanOrEqual(PRECISION_FLOOR);
    expect(recall, report).toBeGreaterThanOrEqual(RECALL_FLOOR);
    expect(falseFireRate, report).toBeLessThanOrEqual(FALSE_FIRE_CEILING);
  });
});
