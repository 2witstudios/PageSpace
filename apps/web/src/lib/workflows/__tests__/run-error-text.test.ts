import { describe, expect, it } from 'vitest';
import { MODEL_ENTITLEMENT_MESSAGES } from '@/lib/ai/core/model-entitlement';
import { BYOK_UNAVAILABLE_MESSAGE } from '@/lib/ai/core/byok-responses';
import { BYOK_REFUSALS } from '@/lib/ai/core/plane-inference-fetch';
import { AGENTS_AUTONOMOUS_REFUSED, modelDecision } from '@pagespace/lib/organizations/org-action-decisions';
import { DEFAULT_ORG_POLICIES } from '@pagespace/lib/organizations/policies-core';
import { AUTOMATION_SKIP_ERRORS, COMPLETION_RETRY_EXPIRED_REASON, DUE_DATE_PASSED_TRIGGER_REASON, TASK_UNREADABLE_REASON } from '@pagespace/lib/permissions/automation-ownership';
import { publicTrigger, runErrorText } from '../run-error-text';

const FAILED = "This run didn't finish because something went wrong.";
const SKIPPED = 'This run was skipped.';

describe('runErrorText', () => {
  it('should replace provider, database and other raw text of a failed run', () => {
    for (const raw of [
      'AI provider error: 401 from https://api.example.test/v1/keys/k_123',
      'Failed query: select "id" from "pages" where "id" = $1 params: abc123',
      'Cannot read properties of undefined (reading \'id\')\n    at runExecution (/app/server.js:10:4)',
      'Page "Salaries 2027" not found',
      '',
    ]) expect(runErrorText('error', raw)).toBe(FAILED);
  });

  it('should name only the number of a step that failed, not its tool or what the tool said', () => {
    expect(runErrorText('error', 'step 2 (read_page): Page "Salaries 2027" not found')).toBe("Step 2 of this workflow didn't finish.");
  });

  it('should keep a cause the owner can act on when an agent step stored it, and only then', () => {
    expect(runErrorText('error', 'step 1 (ai): Agent page is in trash')).toBe("Step 1 didn't finish. Its agent is in the trash.");
    expect(runErrorText('error', `step 3 (ai): ${MODEL_ENTITLEMENT_MESSAGES.subscription_required}`)).toBe(`Step 3 didn't finish. ${MODEL_ENTITLEMENT_MESSAGES.subscription_required}`);
    expect(runErrorText('error', 'step 1 (ai): AI provider error: 401 from https://api.example.test')).toBe("Step 1 of this workflow didn't finish.");
    expect(runErrorText('error', 'step 1 (read_page): Agent page is in trash')).toBe("Step 1 of this workflow didn't finish.");
  });

  it('should keep the causes the drive\'s owner can act on', () => {
    expect(runErrorText('error', 'Agent page is in trash')).toBe('Its agent is in the trash.');
    expect(runErrorText('error', 'Agent page not found')).toBe("Its agent wasn't found, or the person this runs as can't open it.");
    expect(runErrorText('error', 'Workflow has ai steps but no effective agent page')).toBe('It has a step for an agent, but no agent is chosen.');
    expect(runErrorText('error', 'step 2 (ai): ai step has no agentPageId (step or workflow)')).toBe("Step 2 didn't finish. It has a step for an agent, but no agent is chosen.");
    expect(runErrorText('error', 'Workflow run timed out (stuck in running state)')).toBe('It took too long and was stopped.');
    expect(runErrorText('error', MODEL_ENTITLEMENT_MESSAGES.subscription_required)).toBe(MODEL_ENTITLEMENT_MESSAGES.subscription_required);
    expect(runErrorText('error', 'toString')).toBe(FAILED);
  });

  it('should keep a refusal the screens read, whatever status it was stored with', () => {
    for (const status of ['error', 'cancelled']) {
      expect(runErrorText(status, 'AI credit gate denied: out_of_credits')).toBe('AI credit gate denied: out_of_credits');
      expect(runErrorText(status, 'AI credit gate denied: source_refused (drive_wallet_empty)')).toBe('AI credit gate denied: source_refused (drive_wallet_empty)');
    }
    expect(runErrorText('error', 'AI credit gate denied: source_refused (/etc/secret)')).toBe(FAILED);
  });

  it("should say that an organization's policy stopped the model, or that a personal key can't be used", () => {
    for (const policies of [{ ...DEFAULT_ORG_POLICIES, providerAllowlist: [] }, { ...DEFAULT_ORG_POLICIES, modelAllowlist: [] }]) {
      const decision = modelDecision(policies, { provider: 'p', modelId: 'm' });
      if (decision.ok) throw new Error('the policy should refuse');
      expect(runErrorText('error', `AI provider error: ${decision.message}`)).toBe(decision.message);
      expect(runErrorText('error', `step 2 (ai): AI provider error: ${decision.message}`)).toBe(`Step 2 didn't finish. ${decision.message}`);
    }
    expect(runErrorText('error', `AI provider error: ${BYOK_UNAVAILABLE_MESSAGE}`)).toBe("Its creator's own OpenRouter key is switched on, but it can't be used right now.");
  });

  it("should say so when the creator's own key was refused during the call, without addressing the reader", () => {
    for (const { message } of Object.values(BYOK_REFUSALS)) {
      const text = runErrorText('error', `AI provider error: ${message}`);
      expect(text).toMatch(/OpenRouter/);
      expect(text).not.toMatch(/\b[Yy]our?\b/);
      expect(runErrorText('error', `step 2 (ai): AI provider error: ${message}`)).toBe(`Step 2 didn't finish. ${text}`);
    }
  });

  it('should word the causes a trigger stores itself', () => {
    const shown = (lastFireError: string) => publicTrigger({ lastFireError }).lastFireError;
    expect(shown('rate_limited')).toBe('Too many deliveries arrived at once.');
    expect(shown('Task moved to trash')).toBe('Task moved to trash');
    expect(shown('Drive moved to trash')).toBe('Drive moved to trash');
    expect(shown(DUE_DATE_PASSED_TRIGGER_REASON)).toBe('The due date had passed before this could run');
    expect(shown(COMPLETION_RETRY_EXPIRED_REASON)).toBe('The task was completed too long ago to run this now');
    expect(shown(TASK_UNREADABLE_REASON)).toBe("The person this runs as can't open the task any more.");
    expect(shown('Task no longer completed')).toBe('The task was reopened before this could run.');
    expect(shown('Due date cleared')).toBe("The task's due date was removed, so this did not run.");
    expect(shown('Workflow owner no longer has access to the drive')).toBe('Its creator can no longer open this drive.');
    expect(shown('Agent page and workflow are in different drives (binding stale after a page move)')).toBe('Its agent and its workflow are no longer in the same drive.');
    expect(shown('Failed query: select 1 params: abc')).toBe(FAILED);
  });

  it('should keep why a calendar run was skipped', () => {
    for (const stored of ['Calendar event was trashed', 'Calendar event not found', 'Calendar event deleted']) expect(runErrorText('cancelled', stored)).toBe(stored);
  });

  it('should have its own sentence for every internal text a skipped run stores, so a new one needs one too', () => {
    const sentences = Object.values(AUTOMATION_SKIP_ERRORS).map((stored) => runErrorText('cancelled', stored));
    expect(new Set(sentences).size).toBe(sentences.length);
    for (const sentence of sentences) {
      expect(sentence).not.toBe(SKIPPED);
      expect(sentence).toMatch(/^[A-Z].*\.$/);
      expect(sentence).not.toMatch(/[a-z]_[a-z]|credit gate|Automation skipped/);
    }
  });

  it("should keep the policy sentence of a run agents may not start, and never show a skipped run's unknown text", () => {
    expect(runErrorText('cancelled', AGENTS_AUTONOMOUS_REFUSED)).toBe(AGENTS_AUTONOMOUS_REFUSED);
    expect(runErrorText('cancelled', 'Automation skipped: brand_new_code (someone added this)')).toBe(SKIPPED);
  });

  it('should keep why a task trigger was turned off, which stores no status', () => {
    expect(runErrorText('error', 'Disabled by user')).toBe('Disabled by user');
    expect(runErrorText('error', 'Task completed before due date')).toBe('The task was completed before its due date, so this did not run.');
  });

  it('should have nothing to say about a run with no error', () => {
    expect(runErrorText('success', null)).toBeNull();
    expect(runErrorText('error', null)).toBeNull();
  });
});
