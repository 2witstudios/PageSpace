import { describe, it, expect, vi } from 'vitest';
import { isAIErrorCause } from '../aiErrorCause';
import { restoreRefusedDraft } from '../restoreRefusedDraft';
import { toErrorCause } from '../toErrorCause';

// CHAT-4: "message too large" is only actionable if the message is still there to trim. A send
// clears the composer up front, so a refusal for size must put the draft back.

const tooLarge = () => {
  const cause = toErrorCause(413, { code: 'chat_body_too_large' });
  return new Error(cause.message, { cause });
};

describe('restoreRefusedDraft', () => {
  it('given a send refused as too large, should restore the draft and still reject', async () => {
    const restore = vi.fn();
    const send = Promise.reject(tooLarge());

    await expect(restoreRefusedDraft(send, restore)).rejects.toThrow(/too large/i);
    expect(restore).toHaveBeenCalledTimes(1);
  });

  it('given a send refused because the page is outdated, should restore the draft and still reject', async () => {
    const restore = vi.fn();
    const cause = toErrorCause(410, { error: 'gone' });

    await expect(
      restoreRefusedDraft(Promise.reject(new Error(cause.message, { cause })), restore),
    ).rejects.toThrow('PageSpace has been updated. Reload to continue.');
    expect(restore).toHaveBeenCalledTimes(1);
  });

  it('given a send refused because the chat could not be started, should restore the draft to try again with', async () => {
    const restore = vi.fn();
    const cause = toErrorCause(503, { error: 'new_chat_unavailable' });
    expect(isAIErrorCause(cause)).toBe(true);

    await expect(
      restoreRefusedDraft(Promise.reject(new Error(cause.message, { cause })), restore),
    ).rejects.toThrow(/Nothing was charged/);
    expect(restore).toHaveBeenCalledTimes(1);
  });

  it('given a send that failed for another reason, should leave the composer alone', async () => {
    const restore = vi.fn();
    const cause = toErrorCause(402, { error: 'out_of_credits' });

    await expect(
      restoreRefusedDraft(Promise.reject(new Error(cause.message, { cause })), restore),
    ).rejects.toThrow();
    expect(restore).not.toHaveBeenCalled();
  });

  it('given a send that succeeded, should restore nothing and resolve with its value', async () => {
    const restore = vi.fn();

    await expect(restoreRefusedDraft(Promise.resolve('ok'), restore)).resolves.toBe('ok');
    expect(restore).not.toHaveBeenCalled();
  });

  it('given no send at all (wrapSend had no conversation), should pass it through', () => {
    const restore = vi.fn();
    expect(restoreRefusedDraft(undefined, restore)).toBeUndefined();
  });
});
