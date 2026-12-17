/**
 * A RATCHET ON THE DUPLICATION BETWEEN THE TWO TURN STRATEGIES.
 *
 * `handle-chat-turn.ts`'s docblock argues — correctly — that
 * `runPageChatTurn` and `runGlobalChatTurn` should not collapse into one
 * function with twenty conditionals, several of them security decisions. What
 * that argument does NOT license is the two drifting into copies of each
 * other, and they already have: `5c1bc5410` on this branch is titled "bring
 * the global assistant to parity with the page chat".
 *
 * Two reviews measured the overlap independently and the epic's docs now state
 * the figure. A stated figure with nothing enforcing it is exactly the failure
 * mode §5 of `docs/2.0-architecture/agent-sessions.md` names — a description
 * the code no longer enforces is worse than no description — so this test does
 * two things:
 *
 *   1. RATCHET. New copy-paste between the two files fails here. Not a
 *      prohibition on duplication, a prohibition on MORE of it: the current
 *      figure is the ceiling, and it may only be lowered.
 *   2. DRIFT GUARD. The number written in the two prose homes must equal the
 *      number this test measures, so nobody can reduce the duplication and
 *      leave the docs overstating it, or add some and leave them understating
 *      it.
 *
 * Deliberately a LINE-SET measure rather than a clone detector: it needs no
 * dependency, it is trivially reproducible by hand (`strip comments and
 * blanks, intersect, keep the long ones`), and its failure message can say
 * exactly what to do. It undercounts real duplication — reordered or slightly
 * edited copies do not register — which is the right direction for a ratchet.
 */
import { describe, it, expect } from 'vitest';
import { existsSync, readFileSync } from 'fs';
import path from 'path';

const DIR = path.resolve(__dirname, '..');
const PAGE = path.join(DIR, 'page-chat-turn.ts');
const GLOBAL = path.join(DIR, 'global-chat-turn.ts');
const ENTRY = path.join(DIR, 'handle-chat-turn.ts');
/**
 * The repo root, found by walking up to the directory that holds `docs/`,
 * rather than counting seven `..` segments — that count is invisible to a
 * reader and silently wrong the moment this file moves. Throws with a usable
 * message if the walk fails, instead of an ENOENT from inside an assertion.
 */
const repoRoot = (): string => {
  let dir = __dirname;
  for (let i = 0; i < 12; i += 1) {
    if (existsSync(path.join(dir, 'docs', '2.0-architecture'))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  throw new Error(
    'turn-duplication-ratchet: could not locate the repo root from ' +
      `${__dirname}. If the docs moved, update this test's SPEC path.`,
  );
};
const SPEC = path.join(repoRoot(), 'docs/2.0-architecture/agent-sessions.md');

/**
 * The recorded ceiling. LOWER THIS when you remove duplication — the drift
 * guard below will tell you to, because the prose has to move with it.
 *
 * The epilogue (stream construction, `onFinish`, terminal persist, hold
 * settle, telemetry) is where most of it lives and is the extraction that
 * would pay first; see the entry's docblock.
 *
 * 158 → 161 (lane ow-c3, wallet-aware gate): the turn's credit state (wallet, source,
 * funding tier) was EXTRACTED to `turn-credit.ts` rather than copied into both turns;
 * the three new identical lines are the two imports of that shared module and the one
 * declaration of its value, which any extraction shared by both files adds.
 *
 * 161 → 160 (lane ow-fix-2720): the global turn's spend-target import now also names
 * PERSONAL_SPEND (its spend drive comes only from the server-resolved contextRef), so that
 * import line is no longer identical to the page turn's.
 *
 * 160 → 159 (D-OW-42 final cutover): the turns' personal-tier reads (gate tier and
 * deployment capability) moved into `personalTurnTiers` in `turn-credit.ts`, replacing the
 * identical subscription-tier type import each turn carried.
 *
 * 159 → 160 (spend-gate, SPEND-8 cutover): the global turn no longer names PERSONAL_SPEND (a
 * turn with no server-resolved drive has no drive, so conversationSpend covers it), which makes
 * its spend-target import byte-identical to the page turn's again — the 161 → 160 step undone.
 * Both turns need that one import; there is nothing to extract.
 *
 * 160 → 161 (POL-8 tool boundary): both turns hand their tools the model they resolved
 * through the shared `toolModelContext` (tool-model-context.ts) rather than a copied pair;
 * the one new identical line is that shared module's import.
 *
 * 161 → 163 (POL-8 command pages): both turns judge their command chips against the
 * model they resolved through the shared `commandsForModel` (command-model-policy.ts);
 * the two new identical lines are its import and its one call.
 * 163 → 153 (assistant-surface extraction): master's Imago work extracted the
 * assistant context/tool assembly the Global Assistant shared with Imago into
 * `assistant-surface.ts`; ten formerly duplicated lines now have one home.
 *
 * 153 → 154 (content-safety PR 1, re-upload block): a blocklisted chat attachment is refused
 * at the user-message save. That mapping was EXTRACTED to `user-message-save-refusal.ts`
 * together with the deleted-conversation 404 both turns already copied, so one identical
 * line (the `instanceof` branch) left and two arrived: the shared module's import and its
 * one call.
 *
 * 154 → 155 (local environments, session awareness): both turns hand the per-turn
 * SESSION ENVIRONMENT block (where an env-bound session runs) to the volatile context.
 * The lookup is EXTRACTED — it rides the shared `withEnvApprovalTool` both turns already
 * call — so the one new identical line is that block's field on the builder call.
 *
 * 155 → 156 (final reply guarantee): both turns stop on `finishWithReply` instead of a bare
 * `hasToolCall(finish)` so a silent finish gets a text-only reply step. The rule and the
 * forced step are EXTRACTED to `final-reply.ts` and the shared `agentLoopPrepareStep`; the
 * one new identical line is that module's import.
 *
 * 156 → 155 (chat turn contract, CHAT-2/3): both turns now read a resolved `TurnIntent`
 * instead of the request's message array, and a regenerate is server-side. The @mention and
 * command-plan block both turns copied inline was EXTRACTED to `answered-message-prompts.ts`
 * (a regenerate needs it without the user-message save), and the regenerate read/supersede
 * and its refusals live once in `regenerate-turn.ts`. The new identical lines are those
 * modules' imports and calls, the intent destructure, the trimmed stream history, and the
 * `else if (intent.kind === 'regenerate')` branch each turn must take on the intent; the
 * extraction removed more than they added.
 *
 * 155 → 151 (same slice, /simplify pass): the UI stream's history went (both turns now pass
 * `originalMessages: []`, so the second full-history sanitize and its import are gone), the
 * regenerate read takes each turn's own row converter directly, and the intent helper moved
 * next to the intent.
 *
 * 151 → 153 (same slice, /code-review fixes): a regenerate supersedes its replies only after
 * every refusal (and after taking the conversation over), and its stored images face the vision
 * gate. Both live in the shared `regenerate-turn.ts`; the two new identical lines are their calls.
 *
 * 156 → 158 (SLP-2, notify_user): both turns offer `notify_user`, defined once in
 * `notify-user-tools.ts`, and hand it the id their reply is persisted under. The two new
 * identical lines are that shared module's import and the one `assistantMessageId` field on
 * each turn's tool context; the tool and its delivery policy have one home.
 *
 * 153 + 2 → 155 (merge of the two above): the chat turn contract measured 153 on its own and
 * SLP-2 added its two shared-module lines, so the merged turns measure 155.
 * 155 → 156 (presentation tools): the one addition imports the shared host resolver.
 * 156 → 157 (IMG-SET): both turns now import the same model resolver. The page turn reuses its
 * resolved pair for image capability and spend checks on the built-in assistant.
 * 157 → 159 (execute-tool hardening): both turns hand `streamText` the same
 * `repairDeferredToolCall`, defined once in `execute-tool-envelope.ts`. The two new identical
 * lines are that shared module's import and the one `experimental_repairToolCall` field.
 * 159 → 158 (skill-permissions): the page turn now picks its skill settings per agent, so one
 * previously shared skill-catalog line differs between the turns.
 * 158 → 157 (skill router): the router's turn wiring (start routing from the permitted skills,
 * fold the routed bodies into the volatile context) lives once in `turn-skills.ts`; the turns'
 * shared `toSentMessages` definition moved there with it, and the catalog-prompt line is gone.
 */
const RECORDED_IDENTICAL_LINES = 157;

/** Substantive lines: no blanks, no comments, trimmed. */
const substantiveLines = (file: string): string[] =>
  readFileSync(file, 'utf8')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !/^(\/\/|\/\*|\*)/.test(line));

/**
 * Identical lines of 40+ characters. The length floor keeps the measure
 * meaningful: `});`, `}` and `try {` are identical in every TypeScript file
 * ever written and say nothing about duplicated logic.
 */
const identicalSubstantiveLines = (): string[] => {
  const page = new Set(substantiveLines(PAGE));
  const global = new Set(substantiveLines(GLOBAL));
  return [...page].filter((line) => global.has(line) && line.length >= 40).sort();
};

describe('page/global turn duplication', () => {
  it(`does not exceed the recorded ${RECORDED_IDENTICAL_LINES} identical substantive lines`, () => {
    const identical = identicalSubstantiveLines();

    expect(
      identical.length,
      `The two turn strategies now share ${identical.length} identical substantive lines, up from ` +
        `${RECORDED_IDENTICAL_LINES}. Something was copied between page-chat-turn.ts and ` +
        `global-chat-turn.ts rather than shared. Extract it (start-chat-generation.ts is the ` +
        `precedent) — or, if the duplication is genuinely justified, raise the ceiling in this ` +
        `file AND in the two prose homes the drift guard below checks.`,
    ).toBeLessThanOrEqual(RECORDED_IDENTICAL_LINES);
  });

  it('is described accurately by the entry docblock and the epic spec', () => {
    const identical = identicalSubstantiveLines();
    // Exact, not `<=`, and the direction that surprises people is DOWN: if you
    // just removed duplication, this fails on purpose. Lower
    // RECORDED_IDENTICAL_LINES and the two prose figures together — that is
    // the whole mechanism keeping the docs from overstating a gap someone
    // already closed.
    expect(
      identical.length,
      `The measurement is ${identical.length} but this file records ` +
        `${RECORDED_IDENTICAL_LINES}. If you REDUCED the duplication: lower ` +
        `RECORDED_IDENTICAL_LINES here, and update the figure in ` +
        `handle-chat-turn.ts and docs/2.0-architecture/agent-sessions.md to ` +
        `match. If you added some, the ratchet above already told you.`,
    ).toBe(RECORDED_IDENTICAL_LINES);

    for (const [label, file] of [
      ['handle-chat-turn.ts', ENTRY],
      ['docs/2.0-architecture/agent-sessions.md', SPEC],
    ] as const) {
      expect(
        readFileSync(file, 'utf8'),
        `${label} states a duplication figure that no longer matches the measurement ` +
          `(${identical.length}). Update the prose, or you have left this epic's own docs ` +
          `saying something the code does not.`,
      ).toContain(`${RECORDED_IDENTICAL_LINES} substantive lines`);
    }
  });

  it('still concentrates in the epilogue — the region the extraction plan names', () => {
    // Not a count but a shape: if the shared lines stopped being the
    // stream/settle/telemetry tail, the recorded extraction target would be
    // pointing at the wrong place, and the plan would quietly be wrong rather
    // than merely unfinished.
    const identical = identicalSubstantiveLines();
    const epilogueMarkers = identical.filter((line) =>
      /onFinish|releaseHold|settle|streamText|createUIMessageStream|activeStreamId/i.test(line),
    );

    expect(epilogueMarkers.length).toBeGreaterThan(0);
  });
});
