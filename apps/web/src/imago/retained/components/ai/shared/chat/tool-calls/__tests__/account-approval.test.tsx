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

const approve = () => fireEvent.click(screen.getByRole('button', { name: 'Approve once' }));
const close = () => fireEvent.click(screen.getByRole('button', { name: 'Close without approving' }));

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

  it.each([
    [true, new ApiRequestError('invalid_request', 400)],
    [false, new ApiRequestError('invalid_request', 400)],
    [false, new ApiRequestError('not_configured', 503)],
  ])('given the server refuses the approval (passkey asked for: %s, %s), should say so without blaming the passkey, and never say Approved', async (stepUp, refusal) => {
    post.mockRejectedValue(refusal);
    show('http_request', waiting(stepUp));
    approve();
    await screen.findByText('This attempt was refused and approved nothing new.');
    expect(screen.queryByText(/a passkey is needed/)).toBeNull();
    expect(screen.queryByText(/^Approved/)).toBeNull();
    expect(screen.getByRole('button', { name: 'Approve once' })).toBeEnabled();
  });

  it.each([new ApiRequestError('Failed to approve request', 500), new TypeError('Failed to fetch')])('given no clear answer (%s), should not claim that nothing was approved, open or closed', async (error) => {
    post.mockRejectedValue(error);
    show('http_request', waiting(false));
    approve();
    await screen.findByText(/^Could not confirm the approval\. It may have been recorded/);
    expect(screen.queryByText(/Nothing was/)).toBeNull();
    close();
    expect(screen.getByRole('status')).toHaveTextContent('it may have been recorded');
    expect(screen.queryByText(/Nothing was/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Show again' }));
    expect(screen.getByText(/^Could not confirm the approval/)).toBeInTheDocument();
  });

  it.each(['http_request', 'ssh_exec', 'browser_login'])('given %s is closed without approving, should send nothing, say so, and let the person open it again', (toolName) => {
    show(toolName, waiting(true));
    close();
    expect(screen.getByRole('status')).toHaveTextContent('Card closed. Closing sends nothing: the agent has not been told, and an earlier approval is not cancelled.');
    // After a reload the card cannot know whether this was approved before.
    expect(screen.queryByText(/Nothing was sent/)).toBeNull();
    expect(screen.getByRole('status')).toHaveTextContent('Send an email');
    expect(screen.queryByRole('button', { name: 'Approve once' })).toBeNull();
    expect(post).not.toHaveBeenCalled();
    expect(runWebauthnStepUp).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Show again' }));
    expect(screen.getByRole('button', { name: 'Approve once' })).toBeEnabled();
  });

  it.each(['http_request', 'ssh_exec', 'browser_login'])('given %s, should name the account, and still work for a request made before the name was recorded', (toolName) => {
    const request = waiting(false);
    const { unmount } = show(toolName, { ...request, approval: { ...request.approval, subject: { ...request.approval.subject, account: 'Work inbox' } } });
    expect(screen.getByText('Account: Work inbox')).toBeInTheDocument();
    unmount();
    show(toolName, request);
    expect(screen.queryByText(/^Account:/)).toBeNull();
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

  describe('the request body', () => {
    const withBody = (body: unknown, bodyBytes = 12_345) => {
      const request = waiting(false);
      return { ...request, approval: { ...request.approval, subject: { headline: 'POST', origin: 'https://api.example.com', path: '/send', bodyBytes, body } } };
    };

    it('given text, should show it as plain text and nothing about a cut', () => {
      show('http_request', withBody({ kind: 'text', type: 'application/json', text: '{"to":"<b>a</b>"}', shownChars: 17, totalChars: 17, redacted: false }));
      expect(screen.getByLabelText('Request body')).toHaveTextContent('{"to":"<b>a</b>"}');
      expect(screen.getByText('Body (application/json, 12,345 bytes):')).toBeInTheDocument();
      expect(screen.queryByText(/Showing the first/)).toBeNull();
      expect(screen.queryByText(/are hidden here/)).toBeNull();
    });

    it('given a cut and hidden values, should say both', () => {
      show('http_request', withBody({ kind: 'text', type: null, text: 'start', shownChars: 5, totalChars: 12345, redacted: true }));
      expect(screen.getByText('Showing the first 5 of 12,345 characters. The rest is sent too.')).toBeInTheDocument();
      expect(screen.getByText(/look like keys or passwords are hidden here/)).toBeInTheDocument();
    });

    it.each([
      [{ kind: 'binary', type: 'image/png', bytes: 12345 }, 'Body: 12,345 bytes (image/png). It is not plain text, so it can’t be shown.'],
      [{ kind: 'from_script', type: 'application/json' }, 'This request came from a script. PageSpace can’t show its contents (12,345 bytes, application/json). Approve only if you know what the script sends.'],
      [{ kind: 'from_script', type: null }, 'This request came from a script. PageSpace can’t show its contents (12,345 bytes). Approve only if you know what the script sends.'],
      [undefined, 'Body: 12,345 bytes. It is not shown here.'],
    ])('given %j, should give its size and why it is not shown', (body, sentence) => {
      show('http_request', withBody(body));
      expect(screen.getByText(sentence)).toBeInTheDocument();
    });

    describe('given an email', () => {
      const cut = (text: string) => ({ text, shownChars: text.length, totalChars: text.length, redacted: false });
      const body = { kind: 'text', type: 'application/json', ...cut('{"raw":"VG86"}') };
      const mail = (over: object = {}) => ({
        kind: 'message', draft: false, fields: [{ name: 'To', value: cut('a@example.com') }, { name: 'Bcc', value: cut('b@example.com') }],
        text: cut('Hello'), html: null, attachments: [], otherHeaders: null, notes: [], ...over,
      });
      const showMail = (value: object) => {
        const output = waiting(false);
        return show('http_request', { ...output, approval: { ...output.approval, subject: { headline: 'POST', bodyBytes: 14, body, mail: value } } });
      };

      it('should show who gets it and what it says, and keep the request as sent', () => {
        showMail(mail({ attachments: [{ name: { ...cut('plan.pdf'), totalChars: 300 }, type: cut('application/pdf'), bytes: 1234 }] }));
        expect(screen.getByText('This sends an email.')).toBeInTheDocument();
        expect(screen.getByText('b@example.com')).toBeInTheDocument();
        expect(screen.getByLabelText('Text')).toHaveTextContent('Hello');
        expect(screen.getByRole('listitem')).toHaveTextContent('plan.pdf (application/pdf, 1,234 bytes)Showing the first 8 of 300 characters.');
        expect(screen.getByLabelText('Request body')).toHaveTextContent('VG86');
      });

      it('should say what it does not show', () => {
        showMail(mail({ draft: true, html: cut('<img>'), notes: ['html_differs', 'undecoded_part'], otherHeaders: cut('resent-to'), text: { ...cut('Hel'), totalChars: 5 } }));
        expect(screen.getByText('This saves a draft. It does not send it.')).toBeInTheDocument();
        expect(screen.getByText(/most people will see instead/)).toBeInTheDocument();
        expect(screen.getByText(/could not be decoded and is not shown/)).toBeInTheDocument();
        expect(screen.getByText(/values are not shown: resent-to/)).toBeInTheDocument();
        expect(screen.getByText(/first 3 of 5 characters/)).toBeInTheDocument();
      });

      it.each([['unreadable', /could not be decoded/], ['saved_draft', /already saved in Gmail/]])('given it is %s, should say so and show the request', (kind, sentence) => {
        showMail({ kind });
        expect(screen.getByText(sentence)).toBeInTheDocument();
        expect(screen.getByLabelText('Request body')).toBeInTheDocument();
      });
    });

    it('given no body, should say nothing about one', () => {
      show('http_request', withBody(undefined, 0));
      expect(screen.queryByText(/^Body/)).toBeNull();
    });
  });
});
