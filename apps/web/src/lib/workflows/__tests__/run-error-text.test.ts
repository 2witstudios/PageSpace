import { describe, expect, it } from 'vitest';
import { MODEL_ENTITLEMENT_MESSAGES } from '@/lib/ai/core/model-entitlement';
import { runErrorText } from '../run-error-text';

const FAILED = "This run didn't finish because something went wrong.";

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
    expect(runErrorText('error', 'Agent page not found')).toBe('Its agent no longer exists.');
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

  it('should keep the text of a skipped run, which is always written here', () => {
    expect(runErrorText('cancelled', 'Agents may not run on their own in this organization.')).toBe('Agents may not run on their own in this organization.');
  });

  it('should have nothing to say about a run with no error', () => {
    expect(runErrorText('success', null)).toBeNull();
    expect(runErrorText('error', null)).toBeNull();
  });
});
