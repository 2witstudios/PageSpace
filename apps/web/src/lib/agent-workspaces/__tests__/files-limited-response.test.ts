import { describe, expect, it } from 'vitest';
import { filesLimitedResponse } from '../files-limited-response';

const NOW = new Date('2026-12-01T12:00:00Z');

describe('filesLimitedResponse', () => {
  it.each([
    [20, '1 minute'],
    [61, '2 minutes'],
    [59 * 60, '59 minutes'],
    [60 * 60, '1 hour'],
    [61 * 60, '2 hours'],
    [23 * 3600 + 1, '24 hours'],
  ])('%i seconds: %s', async (seconds, wait) => {
    const nextAt = new Date(NOW.getTime() + seconds * 1000);
    const response = filesLimitedResponse(nextAt, NOW);
    expect([response.status, response.headers.get('retry-after')]).toEqual([429, String(seconds)]);
    const body = await response.json();
    expect(body).toMatchObject({ reason: 'files_limited', nextAt: nextAt.toISOString() });
    expect(body.error).toContain('cannot be paid for right now');
    expect(body.error).not.toMatch(/credits/i);
    expect(body.error).toContain(`You can try again in ${wait}.`);
  });
});
