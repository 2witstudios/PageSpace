/**
 * The approval card (GA wave 2, leaf 5; LEN-1, LEN-3) renders the FROZEN
 * request the server hands it (as the machine signed it), speaks plainly, and
 * a click posts the owner's decision — no passkey — then submits the route's
 * answer as the tool result under the tool's own name, never as an ask_user
 * answer.
 */
import React from 'react';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
const fetchWithAuthMock = vi.hoisted(() => vi.fn());
vi.mock('@/lib/auth/auth-fetch', () => ({ fetchWithAuth: (...args: unknown[]) => fetchWithAuthMock(...args) }));

import { AskUserAnswerProvider } from '../ask-user/AskUserAnswerContext';
import { EnvApprovalCard, RESTORED_UNREACHABLE_NOTICE, fileLines, frozenRequestRows, type PendingApprovalView } from '../env-approval/EnvApprovalCard';

const PENDING: PendingApprovalView = {
  challengeId: 'ch_1',
  envId: 'env_1',
  principal: { userId: 'user_owner', sessionId: 'sess_1', conversationId: 'conv_1' },
  expiresAt: 1_800_000_030_000,
  request: { op: 'exec', cmd: 'sh', args: ['-c', 'git status'], cwd: '/home/o/proj', paths: [], env: { CI: '1' }, timeoutMs: 120_000, maxBytes: 1_048_576, clamped: true },
  // The machine's own word for what an approval covers (LEN-3, LEN-4), and the computer's level (LEN-7).
  coverage: 'program',
  accessLevel: 'ask_me',
  effectiveAccessLevel: null,
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

const part = (over: Record<string, unknown> = {}) => ({ type: 'tool-request_env_approval', toolCallId: 'call_1', state: 'input-available' as const, input: { challengeId: 'ch_1' }, ...over });

describe('EnvApprovalCard', () => {
  /** Every request goes through the auth fetch helper (session + CSRF); a raw window.fetch would be a regression. */
  let fetchMock: ReturnType<typeof vi.fn>;
  let rawFetch: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    fetchMock = fetchWithAuthMock;
    fetchMock.mockReset();
    rawFetch = vi.fn(async () => { throw new Error('raw fetch must not be used — it carries no CSRF token'); });
    vi.stubGlobal('fetch', rawFetch);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    expect(rawFetch).not.toHaveBeenCalled();
  });

  it('frozenRequestRows prints the same fields the daemon prompt does: principal, op, command, cwd, paths, env, limits', () => {
    const rows = frozenRequestRows(PENDING);
    expect(rows.map(([label]) => label)).toEqual(['principal', 'op', 'command', 'cwd', 'env', 'limits']);
    expect(rows).toContainEqual(['command', 'sh -c git status']);
    expect(rows).toContainEqual(['env', 'CI=1']);
    expect(rows).toContainEqual(['limits', 'timeout 120000 ms, output 1048576 bytes (clamped to the machine policy)']);
    expect(frozenRequestRows({ ...PENDING, request: { ...PENDING.request, paths: ['/a', '/b'], env: {} } })).toContainEqual(['paths', '/a, /b']);
  });

  describe('A7: an fs_write request', () => {
    const FILES = [
      { path: '/home/o/proj/src/a.ts', mode: null, bytes: 3, reason: null },
      { path: '/home/o/proj/.git/hooks/pre-commit', mode: 0o755, bytes: 12, reason: 'vcs_metadata' as const },
    ];
    const WRITE: PendingApprovalView = {
      ...PENDING,
      request: { op: 'fs_write', cwd: '/home/o/proj', paths: FILES.map((file) => file.path), writeModes: [null, 0o755], env: {}, timeoutMs: 120_000, maxBytes: 1_048_576, clamped: false },
      files: FILES,
    };

    it('renders every file with its mode, its size and WHY it was escalated — and marks which ones are sensitive', () => {
      // The files are part of the MAIN view (LEN-3): what will be written is what the owner is deciding about.
      const text = fileLines(WRITE).join('\n');
      expect(text).toContain('/home/o/proj/.git/hooks/pre-commit');
      expect(text).toContain('0755');
      expect(text).toContain('12 bytes');
      // The machine's own reason, not a paraphrase composed here.
      expect(text).toContain('version-control metadata');
      // The ordinary file is shown, and is not accused of anything.
      expect(text).toContain('/home/o/proj/src/a.ts');
      expect(text).toMatch(/3 bytes/);
      expect((text.match(/version-control metadata/g) ?? []).length).toBe(1);
    });

    it('renders an exec exactly as it does today (no regression)', () => {
      expect(frozenRequestRows(PENDING).map(([label]) => label)).toEqual(['principal', 'op', 'command', 'cwd', 'env', 'limits']);
    });

    it('shows the byte count rather than the content — the frozen request never carries the bytes at all', async () => {
      fetchMock.mockImplementation(async () => jsonResponse(WRITE));
      render(
        <AskUserAnswerProvider value={{ answerableToolCallIds: new Set(['call_1']), submitAnswers: vi.fn() }}>
          <EnvApprovalCard part={part()} />
        </AskUserAnswerProvider>,
      );
      await waitFor(() => expect(screen.getByTestId('env-approval-files')).toBeTruthy());
      const shown = screen.getByTestId('env-approval-files').textContent ?? '';
      expect(shown).toContain('.git/hooks/pre-commit');
      expect(shown).toContain('12 bytes');
      expect(shown).toContain('version-control metadata');
      expect(shown).not.toContain('would be executable');
    });
  });

  it('fetches the frozen request from the approvals route and renders it verbatim; Allow posts the chosen scope and submits the route\'s answer under request_env_approval', async () => {
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (!init || init.method !== 'POST') return jsonResponse(PENDING);
      expect(url).toBe('/api/env-bridge/approvals/ch_1?envId=env_1');
      // LEN-1: the decision and the scope are the whole of a click.
      expect(JSON.parse(String(init.body))).toEqual({ decision: 'allow', scope: 'until_revoked' });
      return jsonResponse({ challengeId: 'ch_1', outcome: 'allowed', scope: 'until_revoked', exitCode: 0, stdout: 'On branch main', stderr: '', truncated: false });
    });
    const submitAnswers = vi.fn();
    render(
      <AskUserAnswerProvider value={{ answerableToolCallIds: new Set(['call_1']), submitAnswers }}>
        <EnvApprovalCard part={part()} />
      </AskUserAnswerProvider>,
    );
    await waitFor(() => expect(screen.getByTestId('env-approval-request')).toBeTruthy());
    expect(screen.getByTestId('env-approval-request').textContent).toContain('sh -c git status');
    expect(screen.getByTestId('env-approval-request').textContent).toContain('/home/o/proj');
    // The identifiers exist only in the collapsed Details (LEN-3).
    expect(screen.getByTestId('env-approval-request').textContent).toContain('user user_owner, session sess_1, conversation conv_1');
    expect(screen.getByTestId('env-approval-request').closest('details')).not.toBeNull();
    expect(screen.getByTestId('env-approval-summary').textContent).not.toContain('user_owner');
    fireEvent.change(screen.getByLabelText('Remember for'), { target: { value: 'until_revoked' } });
    fireEvent.click(screen.getByTestId('env-approval-allow'));
    await waitFor(() => expect(submitAnswers).toHaveBeenCalledTimes(1));
    expect(submitAnswers).toHaveBeenCalledWith('call_1', expect.objectContaining({ challengeId: 'ch_1', outcome: 'allowed', exitCode: 0 }), 'request_env_approval');
    // Codex P1 on #2583: BOTH the GET and the POST go through fetchWithAuth (the helper that attaches the CSRF token the requireCSRF route demands).
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[0]![1]).toMatchObject({ method: 'GET' });
    expect(fetchMock.mock.calls[1]![1]).toMatchObject({ method: 'POST' });
  });

  it('Deny posts a deny and submits denied', async () => {
    fetchMock.mockImplementation(async (_url: string, init?: RequestInit) => {
      if (!init || init.method !== 'POST') return jsonResponse(PENDING);
      expect(JSON.parse(String(init.body))).toEqual({ decision: 'deny' });
      return jsonResponse({ challengeId: 'ch_1', outcome: 'denied' });
    });
    const submitAnswers = vi.fn();
    render(
      <AskUserAnswerProvider value={{ answerableToolCallIds: new Set(['call_1']), submitAnswers }}>
        <EnvApprovalCard part={part()} />
      </AskUserAnswerProvider>,
    );
    await waitFor(() => expect(screen.getByTestId('env-approval-deny')).toBeTruthy());
    fireEvent.click(screen.getByTestId('env-approval-deny'));
    await waitFor(() => expect(submitAnswers).toHaveBeenCalledWith('call_1', { challengeId: 'ch_1', outcome: 'denied' }, 'request_env_approval'));
  });

  it('LEN-17: a mismatch the server restored is not a final answer — nothing is submitted, Allow stays usable, and the card says to try again', async () => {
    let clicks = 0;
    fetchMock.mockImplementation(async (_url: string, init?: RequestInit) => {
      if (!init || init.method !== 'POST') return jsonResponse(PENDING);
      clicks += 1;
      return clicks === 1
        ? jsonResponse({ challengeId: 'ch_1', outcome: 'mismatch', error: 'approval_mismatch', restored: true }, 409)
        : jsonResponse({ challengeId: 'ch_1', outcome: 'allowed', scope: 'chat', exitCode: 0 });
    });
    const submitAnswers = vi.fn();
    render(
      <AskUserAnswerProvider value={{ answerableToolCallIds: new Set(['call_1']), submitAnswers }}>
        <EnvApprovalCard part={part()} />
      </AskUserAnswerProvider>,
    );
    await waitFor(() => expect(screen.getByTestId('env-approval-allow')).toBeTruthy());
    fireEvent.click(screen.getByTestId('env-approval-allow'));
    await waitFor(() => expect(screen.getByTestId('env-approval-notice').textContent).toBe('Your computer could not match that request yet. Try Allow again.'));
    expect(submitAnswers).not.toHaveBeenCalled();
    expect((screen.getByTestId('env-approval-allow') as HTMLButtonElement).disabled).toBe(false);
    expect(screen.getByTestId('env-approval-deny')).toBeTruthy();
    // The same question, answered again: now the answer is final, and never carries `restored`.
    fireEvent.click(screen.getByTestId('env-approval-allow'));
    await waitFor(() => expect(submitAnswers).toHaveBeenCalledWith('call_1', { challengeId: 'ch_1', outcome: 'allowed', scope: 'chat', exitCode: 0 }, 'request_env_approval'));
    expect(submitAnswers).toHaveBeenCalledTimes(1);
  });

  it('a click whose grant never reached the computer is not a final answer — nothing is submitted, Allow stays usable, and the card says the computer could not be reached', async () => {
    let clicks = 0;
    fetchMock.mockImplementation(async (_url: string, init?: RequestInit) => {
      if (!init || init.method !== 'POST') return jsonResponse(PENDING);
      clicks += 1;
      return clicks === 1
        ? jsonResponse({ challengeId: 'ch_1', outcome: 'failed', scope: 'chat', error: 'not_connected', restored: true, unreachable: true }, 502)
        : jsonResponse({ challengeId: 'ch_1', outcome: 'allowed', scope: 'chat', exitCode: 0 });
    });
    const submitAnswers = vi.fn();
    render(
      <AskUserAnswerProvider value={{ answerableToolCallIds: new Set(['call_1']), submitAnswers }}>
        <EnvApprovalCard part={part()} />
      </AskUserAnswerProvider>,
    );
    await waitFor(() => expect(screen.getByTestId('env-approval-allow')).toBeTruthy());
    fireEvent.click(screen.getByTestId('env-approval-allow'));
    await waitFor(() => expect(screen.getByTestId('env-approval-notice').textContent).toBe(RESTORED_UNREACHABLE_NOTICE));
    expect(submitAnswers).not.toHaveBeenCalled();
    expect((screen.getByTestId('env-approval-allow') as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(screen.getByTestId('env-approval-allow'));
    await waitFor(() => expect(submitAnswers).toHaveBeenCalledWith('call_1', { challengeId: 'ch_1', outcome: 'allowed', scope: 'chat', exitCode: 0 }, 'request_env_approval'));
    expect(submitAnswers).toHaveBeenCalledTimes(1);
  });

  it('a click whose grant never reached the computer, for a question that expired, is submitted as the final answer', async () => {
    fetchMock.mockImplementation(async (_url: string, init?: RequestInit) => {
      if (!init || init.method !== 'POST') return jsonResponse(PENDING);
      return jsonResponse({ challengeId: 'ch_1', outcome: 'failed', scope: 'chat', error: 'not_connected' }, 502);
    });
    const submitAnswers = vi.fn();
    render(
      <AskUserAnswerProvider value={{ answerableToolCallIds: new Set(['call_1']), submitAnswers }}>
        <EnvApprovalCard part={part()} />
      </AskUserAnswerProvider>,
    );
    await waitFor(() => expect(screen.getByTestId('env-approval-allow')).toBeTruthy());
    fireEvent.click(screen.getByTestId('env-approval-allow'));
    await waitFor(() => expect(submitAnswers).toHaveBeenCalledWith('call_1', { challengeId: 'ch_1', outcome: 'failed', scope: 'chat', error: 'not_connected' }, 'request_env_approval'));
    expect(screen.queryByTestId('env-approval-notice')).toBeNull();
  });

  it('LEN-17: a mismatch the server did NOT restore (the question expired) is submitted as the final answer, as before', async () => {
    fetchMock.mockImplementation(async (_url: string, init?: RequestInit) => {
      if (!init || init.method !== 'POST') return jsonResponse(PENDING);
      return jsonResponse({ challengeId: 'ch_1', outcome: 'mismatch', error: 'approval_mismatch' }, 409);
    });
    const submitAnswers = vi.fn();
    render(
      <AskUserAnswerProvider value={{ answerableToolCallIds: new Set(['call_1']), submitAnswers }}>
        <EnvApprovalCard part={part()} />
      </AskUserAnswerProvider>,
    );
    await waitFor(() => expect(screen.getByTestId('env-approval-allow')).toBeTruthy());
    fireEvent.click(screen.getByTestId('env-approval-allow'));
    await waitFor(() => expect(submitAnswers).toHaveBeenCalledWith('call_1', { challengeId: 'ch_1', outcome: 'mismatch', error: 'approval_mismatch' }, 'request_env_approval'));
    expect(screen.queryByTestId('env-approval-notice')).toBeNull();
  });

  it('given the viewer is not the owner (403), shows the refusal and offers no Allow button', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ error: 'Only this machine\'s owner can approve', outcome: 'not_owner' }, 403));
    render(
      <AskUserAnswerProvider value={{ answerableToolCallIds: new Set(['call_1']), submitAnswers: vi.fn() }}>
        <EnvApprovalCard part={part()} />
      </AskUserAnswerProvider>,
    );
    await waitFor(() => expect(screen.getByTestId('env-approval-gone')).toBeTruthy());
    expect(screen.getByTestId('env-approval-gone').textContent).toContain('owner');
    expect(screen.queryByTestId('env-approval-allow')).toBeNull();
  });

  it('outside a live chat surface (no context) or when not answerable, renders read-only — no buttons, no fetch of the decision', async () => {
    fetchMock.mockResolvedValue(jsonResponse(PENDING));
    render(<EnvApprovalCard part={part()} />);
    await waitFor(() => expect(screen.getByTestId('env-approval-request')).toBeTruthy());
    expect(screen.queryByTestId('env-approval-allow')).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('an answered part renders the outcome and never fetches', () => {
    render(<EnvApprovalCard part={part({ state: 'output-available', output: { challengeId: 'ch_1', outcome: 'allowed', scope: '30d', exitCode: 0 } })} />);
    expect(screen.getByTestId('env-approval-answered').textContent).toContain('Approved and run on your machine');
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

/**
 * LEN-1 / LEN-3 — Allow is ONE click that remembers the answer for this chat.
 * No authenticator is involved anywhere: the card does not even import one.
 */
describe("EnvApprovalCard — one click, plainly, remembered for this chat", () => {
  beforeEach(() => {
    fetchWithAuthMock.mockReset();
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('raw fetch must not be used'); }));
  });
  afterEach(() => vi.unstubAllGlobals());

  /** A route that answers the GET with `pending` and every Allow with an allowed outcome. */
  const mockSimpleRoute = (pending: unknown = PENDING) =>
    fetchWithAuthMock.mockImplementation(async (_url: string, init?: RequestInit) =>
      !init || init.method !== 'POST' ? jsonResponse(pending) : jsonResponse({ challengeId: 'ch_1', outcome: 'allowed', scope: 'chat' }),
    );
  const renderCard = (submitAnswers = vi.fn()) => {
    render(
      <AskUserAnswerProvider value={{ answerableToolCallIds: new Set(['call_1']), submitAnswers }}>
        <EnvApprovalCard part={part()} />
      </AskUserAnswerProvider>,
    );
    return submitAnswers;
  };

  it('LEN-1: Allow posts the decision and the chat scope with NO proof, and nothing asks an authenticator', async () => {
    let posted: unknown;
    fetchWithAuthMock.mockImplementation(async (_url: string, init?: RequestInit) => {
      if (!init || init.method !== 'POST') return jsonResponse(PENDING);
      posted = JSON.parse(String(init.body));
      return jsonResponse({ challengeId: 'ch_1', outcome: 'allowed', scope: 'chat' });
    });
    const submitAnswers = renderCard();
    await waitFor(() => expect(screen.getByTestId('env-approval-allow')).toBeTruthy());
    fireEvent.click(screen.getByTestId('env-approval-allow'));
    await waitFor(() => expect(submitAnswers).toHaveBeenCalledTimes(1));
    expect(posted).toEqual({ decision: 'allow', scope: 'chat' });
    // The passkey library is not merely unused, it is not imported: there is no ceremony left to run.
    const source = readFileSync(path.join(import.meta.dirname, '..', 'env-approval', 'EnvApprovalCard.tsx'), 'utf8');
    expect(source).not.toMatch(/simplewebauthn|startAuthentication|assertion/i);
    expect(document.body.textContent).not.toMatch(/passkey|authenticator/i);
  });

  it('LEN-3: the main view is the command, the folder, and ONE sentence on what allowing covers', async () => {
    mockSimpleRoute();
    renderCard();
    await waitFor(() => expect(screen.getByTestId('env-approval-summary')).toBeTruthy());
    const summary = screen.getByTestId('env-approval-summary');
    expect(summary.textContent?.replace(/\s+/g, ' ').trim()).toBe('Your assistant wants to run sh -c git status in /home/o/proj on this computer.');
    expect(summary.querySelector('code')?.textContent).toBe('sh -c git status');
    // The main button remembers for THIS chat, so the sentence says so — it used to say "from any chat".
    expect(screen.getByTestId('env-approval-coverage').textContent).toBe('Allowing also remembers the programs in this command line for this chat, so they run again without asking.');
    // Identifiers, environment and limits are behind "Details".
    const details = screen.getByTestId('env-approval-request').closest('details')!;
    expect(details.open).toBe(false);
    expect(details.textContent).toContain('CI=1');
    expect(details.textContent).toContain('user user_owner');
  });

  it('LEN-3: the dropdown on Allow offers this chat (the default), just this once, and until I revoke it — nothing else', async () => {
    mockSimpleRoute();
    renderCard();
    await waitFor(() => expect(screen.getByTestId('env-approval-scope')).toBeTruthy());
    const select = screen.getByTestId('env-approval-scope') as HTMLSelectElement;
    expect(select.value).toBe('chat');
    expect([...select.options].map((option) => option.textContent)).toEqual(['for this chat', 'just this once', 'until I revoke it']);
  });

  it('LEN-3: the sentence on what allowing covers follows the scope the owner picks', async () => {
    mockSimpleRoute();
    renderCard();
    await waitFor(() => expect(screen.getByTestId('env-approval-summary')).toBeTruthy());
    expect(screen.getByTestId('env-approval-coverage').textContent).toBe('Allowing also remembers the programs in this command line for this chat, so they run again without asking.');
    fireEvent.change(screen.getByLabelText('Remember for'), { target: { value: 'until_revoked' } });
    expect(screen.getByTestId('env-approval-coverage').textContent).toBe('Allowing also remembers the programs in this command line until you revoke it, so they run again without asking.');
    fireEvent.change(screen.getByLabelText('Remember for'), { target: { value: 'once' } });
    expect(screen.getByTestId('env-approval-coverage').textContent).toBe('Allowing runs this once. Nothing is remembered, so the programs in this command line ask again.');
  });

  it('LEN-3 / LEN-7: the card names the computer’s access level once the request is loaded — not before — and says "local environment" only for a computer with none', async () => {
    // Nothing is claimed while the request is still loading.
    fetchWithAuthMock.mockReturnValue(new Promise(() => {}));
    const loading = render(<EnvApprovalCard part={part()} />);
    expect(screen.queryByTestId('env-approval-level')).toBeNull();
    loading.unmount();
    fetchWithAuthMock.mockResolvedValue(jsonResponse(PENDING));
    const first = render(<EnvApprovalCard part={part()} />);
    await waitFor(() => expect(screen.getByTestId('env-approval-level').textContent).toBe('Ask me'));
    first.unmount();
    fetchWithAuthMock.mockResolvedValue(jsonResponse({ ...PENDING, accessLevel: null }));
    render(<EnvApprovalCard part={part()} />);
    await waitFor(() => expect(screen.getByTestId('env-approval-level').textContent).toBe('local environment'));
  });

  it('LEN-3: at Ask me the card says why it asks', async () => {
    mockSimpleRoute();
    renderCard();
    await waitFor(() => expect(screen.getByTestId('env-approval-why').textContent).toBe('This computer is set to Ask me, so each new program waits for you.'));
  });

  it('LEN-9: a command on the always-ask list says why it asks even at Full access, and offers nothing to remember', async () => {
    let posted: unknown;
    fetchWithAuthMock.mockImplementation(async (_url: string, init?: RequestInit) => {
      if (!init || init.method !== 'POST') return jsonResponse({ ...PENDING, coverage: 'never', alwaysAsk: 'delete_home', accessLevel: 'full_access' });
      posted = JSON.parse(String(init.body));
      return jsonResponse({ challengeId: 'ch_1', outcome: 'allowed', scope: 'once' });
    });
    const submitAnswers = renderCard();
    await waitFor(() => expect(screen.getByTestId('env-approval-why').textContent).toContain('looks like it deletes your home folder'));
    expect(screen.getByTestId('env-approval-level').textContent).toBe('Full access');
    expect(screen.getByTestId('env-approval-coverage').textContent).toBe('This is never remembered: you will be asked again next time.');
    expect(screen.queryByTestId('env-approval-scope')).toBeNull();
    fireEvent.click(screen.getByTestId('env-approval-allow'));
    await waitFor(() => expect(submitAnswers).toHaveBeenCalledTimes(1));
    expect(posted).toEqual({ decision: 'allow', scope: 'once' });
  });

  it('LEN-4: an exact-command approval says allowing covers only this exact command line', async () => {
    mockSimpleRoute({ ...PENDING, coverage: 'command' });
    renderCard();
    await waitFor(() => expect(screen.getByTestId('env-approval-coverage').textContent).toBe('Allowing remembers only this exact command line for this chat — one byte different asks again.'));
  });

  it('DENY posts the decision alone — refusing to run is not the dangerous direction', async () => {
    let posted: unknown;
    fetchWithAuthMock.mockImplementation(async (_url: string, init?: RequestInit) => {
      if (!init || init.method !== 'POST') return jsonResponse(PENDING);
      posted = JSON.parse(String(init.body));
      return jsonResponse({ challengeId: 'ch_1', outcome: 'denied' });
    });
    const submitAnswers = renderCard();
    await waitFor(() => expect(screen.getByTestId('env-approval-deny')).toBeTruthy());
    fireEvent.click(screen.getByTestId('env-approval-deny'));
    await waitFor(() => expect(submitAnswers).toHaveBeenCalledTimes(1));
    expect(posted).toEqual({ decision: 'deny' });
  });

  it('still uses fetchWithAuth for the POST — a raw fetch answers 403 CSRF_TOKEN_MISSING (a shipped defect, never reintroduced)', async () => {
    mockSimpleRoute();
    renderCard();
    await waitFor(() => expect(screen.getByTestId('env-approval-allow')).toBeTruthy());
    fireEvent.click(screen.getByTestId('env-approval-allow'));
    await waitFor(() => expect(fetchWithAuthMock).toHaveBeenCalledTimes(2));
    expect(fetchWithAuthMock.mock.calls[1]![1]).toMatchObject({ method: 'POST' });
  });
});
