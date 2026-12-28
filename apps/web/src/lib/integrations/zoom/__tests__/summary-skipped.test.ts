import { describe, expect, it } from 'vitest';
import { REFUSAL_REASONS, SKIP_REASONS } from '@pagespace/lib/billing/spend-refusal-copy';
import { DRIVE_TRASHED_TRIGGER_REASON } from '@pagespace/lib/permissions/automation-ownership';
import { summarySkippedText } from '../summary-skipped';

const skipped = (aiEnrichmentSkipped: string, aiEnrichmentRefusal?: string) =>
  summarySkippedText({ source: 'zoom_transcript', aiEnrichmentSkipped, ...(aiEnrichmentRefusal ? { aiEnrichmentRefusal } : {}) });

describe('summarySkippedText', () => {
  it.each([
    [DRIVE_TRASHED_TRIGGER_REASON, 'this drive was in the trash when the recording was ready.'],
    ['gate_error', "we couldn't check the credits for it."],
    ['no_drive_wallet', 'this drive has no wallet to run automations from.'],
    ['out_of_credits', "there weren't enough credits left to pay for it."],
    ['requires_funding', "there weren't enough credits left to pay for it."],
    ['needs_init', "the credits that pay for it weren't set up yet."],
    ['too_many_in_flight', 'too many AI runs were already in progress.'],
    ['daily_cap_exceeded', 'the daily AI usage limit was reached.'],
    ['source_refused', 'no source could pay for this run.'],
  ])('given %s, should say why', (reason, why) => {
    expect(skipped(reason)).toBe(`No AI summary or action items. Skipped: ${why}`);
  });

  it.each([
    ['drive_wallet_empty', 'the drive wallet was empty.'],
    ['source_cap_reached', 'the person who connected Zoom reached their cap on the drive wallet.'],
    ['creator_departed', 'the person who connected Zoom is no longer in this drive, so nothing runs as them.'],
  ])('given a refused wallet (%s), should name that reason', (refusal, why) => {
    expect(skipped('source_refused', refusal)).toBe(`No AI summary or action items. Skipped: ${why}`);
  });

  it('should have words of its own for every reason a wallet can refuse', () => {
    const unnamed = skipped('source_refused', 'a_reason_from_later');
    const generic = [...REFUSAL_REASONS, ...SKIP_REASONS].filter((reason) => skipped('source_refused', reason) === unnamed);
    // These two are about a source a person picks, which a recording has none of.
    expect(generic).toEqual(['no_source_chosen', 'chosen_wallet_unavailable']);
  });

  it.each([
    [{ summary: 'ai_failed', actionItems: 'ai_failed' }, 'No AI summary or action items. The AI call failed.'],
    [{ summary: 'no_model', actionItems: 'no_model' }, 'No AI summary or action items. No AI model was available.'],
    [{ summary: 'ai_failed' }, 'No AI summary. The AI call failed.'],
    [{ actionItems: 'no_model' }, 'No AI action items. No AI model was available.'],
    [{ summary: 'no_model', actionItems: 'ai_failed' }, 'No AI summary. No AI model was available. No AI action items. The AI call failed.'],
    [{ summary: 'a_reason_from_later' }, 'No AI summary. The AI call failed.'],
    [{}, null],
    ['ai_failed', null],
  ])('given calls that gave nothing (%j), should name what is missing', (aiEnrichmentFailed, line) => {
    expect(summarySkippedText({ source: 'zoom_transcript', aiEnrichmentFailed })).toBe(line);
  });

  it.each([
    ['a summarised recording', { source: 'zoom_transcript' }],
    ['another page', { source: 'mcp', aiEnrichmentSkipped: 'gate_error', aiEnrichmentFailed: { summary: 'ai_failed' } }],
    ['no record', undefined],
    ['something else', 'zoom_transcript'],
  ])('given %s, should say nothing', (_what, metadata) => {
    expect(summarySkippedText(metadata)).toBeNull();
  });
});
