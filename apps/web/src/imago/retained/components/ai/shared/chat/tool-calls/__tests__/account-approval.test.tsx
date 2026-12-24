// @vitest-environment jsdom
import '@/imago/retained/test/setup';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';

const { post, runWebauthnStepUp } = vi.hoisted(() => ({ post: vi.fn(), runWebauthnStepUp: vi.fn() }));
vi.mock('@/lib/auth/auth-fetch', async (original) => ({ ...(await original<object>()), post }));
vi.mock('@/lib/auth/step-up-ceremony', () => ({ runWebauthnStepUp }));

import { ApiRequestError } from '@/lib/auth/auth-fetch';
import { renderToolContent } from '../registry';

const waiting = (stepUp: boolean) => ({
  ok: false,
  error: 'approval_required',
  approval: { accountId: 'acct_1', requestDigest: 'digest_1', subject: { headline: 'Send an email' }, stepUp },
});

const show = (toolName: string, output: Record<string, unknown>) =>
  render(<>{renderToolContent({ toolName, parsedInput: {}, parsedOutput: output, output })}</>);

const approve = () => fireEvent.click(screen.getByRole('button', { name: /approve/i }));

describe('approving an agent account request in the chat', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    post.mockResolvedValue({});
    runWebauthnStepUp.mockResolvedValue('token_1');
  });

  it.each(['http_request', 'ssh_exec', 'browser_login'])('given %s needs a passkey, should confirm it and send the approval', async (toolName) => {
    show(toolName, waiting(true));
    approve();
    await screen.findByText(/^Approved/);
    expect(runWebauthnStepUp).toHaveBeenCalledWith({ action: 'agent_account_approve', accountId: 'acct_1', requestDigest: 'digest_1' });
    expect(post).toHaveBeenCalledWith('/api/agent-accounts/approvals', { accountId: 'acct_1', requestDigest: 'digest_1', stepUpToken: 'token_1' });
  });

  it('given the passkey is refused, should say so and send no approval', async () => {
    runWebauthnStepUp.mockRejectedValue(new Error('no_passkey'));
    show('http_request', waiting(true));
    approve();
    await screen.findByText(/a passkey is needed/);
    expect(post).not.toHaveBeenCalled();
  });

  it.each([true, false])('given the server refuses the approval (passkey asked for: %s), should say so without blaming the passkey, and never say Approved', async (stepUp) => {
    post.mockRejectedValue(new ApiRequestError('Failed to approve request', 500));
    show('http_request', waiting(stepUp));
    approve();
    await screen.findByText('Could not record the approval. Nothing was approved.');
    expect(screen.queryByText(/a passkey is needed/)).toBeNull();
    expect(screen.queryByText(/^Approved/)).toBeNull();
    expect(screen.getByRole('button', { name: 'Approve once' })).toBeEnabled();
  });

  it.each(['http_request', 'ssh_exec', 'browser_login'])('given %s and a person who may not use the account, should say they cannot approve it', async (toolName) => {
    post.mockRejectedValue(new ApiRequestError('account_unavailable', 404));
    show(toolName, waiting(false));
    approve();
    await screen.findByText(/you can’t use this account/);
    expect(screen.queryByText(/^Approved/)).toBeNull();
  });

  it('given no passkey is needed, should send the approval alone', async () => {
    show('http_request', waiting(false));
    approve();
    await screen.findByText(/^Approved/);
    expect(runWebauthnStepUp).not.toHaveBeenCalled();
    expect(post).toHaveBeenCalledWith('/api/agent-accounts/approvals', { accountId: 'acct_1', requestDigest: 'digest_1' });
  });
});
