import React, { useEffect, useMemo, useState } from 'react';
import { ShieldAlert, ShieldCheck, ShieldX } from 'lucide-react';
import { Button } from '@/imago/retained/components/ui/button';
import { Badge } from '@/imago/retained/components/ui/badge';
import { cn } from '@/imago/retained/lib/utils';
import { useAskUserAnswerContext } from '../ask-user/AskUserAnswerContext';
import { fetchWithAuth } from '@/imago/retained/lib/auth/auth-fetch';
import { describeSensitiveWrite, type SensitiveWriteReason } from '@pagespace/lib/env-bridge/classify-write';
import { describeAlwaysAskCommand, type AlwaysAskCommandReason } from '@pagespace/lib/env-bridge/always-ask';
import { ACCESS_LEVEL_LABELS, type AccessLevel } from '@pagespace/lib/env-bridge/access-level';
import type { ApprovalCoverage } from '@pagespace/lib/env-bridge/decide-approval';
import {
  REQUEST_ENV_APPROVAL_TOOL_NAME,
  type EnvApprovalClickResponse,
  type EnvApprovalScope,
  type RequestEnvApprovalOutput,
} from '@/imago/retained/lib/ai/tools/env-approval-tools';

/**
 * The approval card (GA wave 2, leaf 5; LEN-3): the computer owner's click on
 * a request the MACHINE froze.
 *
 * What it shows is fetched from `GET /api/env-bridge/approvals/<challengeId>`
 * — the frozen request as the machine signed it, never the model's
 * paraphrase and never the tool input. Allow / Deny call `POST` on the same
 * route; the server re-issues the identical request with the owner's signed
 * intent and the machine byte-compares before it runs.
 *
 * ONE CLICK, NO PASSKEY (LEN-1, ADR 0010). Being signed in to the same
 * account, as the machine's owner, is what stands behind the click. What
 * still protects the owner lives on the machine: the challenge lookup, the
 * byte-compare, the expiry and the scope.
 *
 * IT SPEAKS PLAINLY (LEN-3). The main view is the command (or the files), the
 * folder it runs in, and one sentence on what allowing covers — in the
 * machine's own closed vocabulary, passed through untouched. The identifiers,
 * environment and limits are in a collapsed "Details" section. Allow is the
 * main button and remembers the answer for THIS chat; a dropdown on it offers
 * Allow once and Allow until I revoke it. Deny needs no confirmation.
 *
 * This card never reuses `ask_user`: the click is an authenticated request
 * to the server, not text the model reads. A test asserts this file does not
 * import the ask_user module.
 */

interface ToolPart {
  type: string;
  toolCallId?: string;
  state?: 'input-streaming' | 'input-available' | 'output-available' | 'output-error' | 'done' | 'streaming';
  input?: unknown;
  output?: unknown;
}

interface EnvApprovalCardProps {
  part: ToolPart;
}

export interface FrozenRequest {
  op: string;
  cmd?: string;
  args?: string[];
  cwd: string;
  paths: string[];
  /** Index-aligned with `paths`, for `fs_write` only. */
  writeModes?: Array<number | null>;
  env: Record<string, string>;
  timeoutMs: number;
  maxBytes: number;
  clamped: boolean;
}

/** What the MACHINE determined about one file of a pending write (hardening A7). */
export interface PendingWriteFile {
  path: string;
  mode: number | null;
  bytes: number;
  /** `null` for an ordinary file in a mixed request. */
  reason: SensitiveWriteReason | null;
}

export interface PendingApprovalView {
  challengeId: string;
  envId: string;
  principal: { userId: string; sessionId: string; conversationId: string };
  expiresAt: number;
  request: FrozenRequest;
  files?: PendingWriteFile[];
  /** What an approval would cover, in the machine's own word (LEN-3, LEN-4). Absent only from an older server. */
  coverage?: ApprovalCoverage;
  /** Why a COMMAND was escalated although nothing else would have asked (LEN-9): the always-ask seatbelt fired. */
  alwaysAsk?: AlwaysAskCommandReason;
  /** The computer's access level (LEN-7); `null` for a computer paired before levels existed. */
  accessLevel?: AccessLevel | null;
  /** The level the machine reported it applies (LEN-8); `null` until it has. */
  effectiveAccessLevel?: AccessLevel | null;
}

type LoadState =
  | { kind: 'loading' }
  | { kind: 'loaded'; pending: PendingApprovalView }
  | { kind: 'gone'; outcome: 'expired' | 'not_owner' | 'unknown'; message: string };

const tryJson = (value: string): unknown => {
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
};

const challengeIdOf = (input: unknown): string | null => {
  const parsed = typeof input === 'string' ? tryJson(input) : input;
  const id = parsed && typeof parsed === 'object' ? (parsed as { challengeId?: unknown }).challengeId : undefined;
  return typeof id === 'string' && id.length > 0 ? id : null;
};

/** What the card says when the machine could not use a click and the question still stands (LEN-17). */
export const RESTORED_MISMATCH_NOTICE = 'Your computer could not match that request yet. Try Allow again.';
export const RESTORED_UNREACHABLE_NOTICE = 'Your computer could not be reached, so nothing ran. Check that it is on and connected, then try Allow again.';

const outputOf = (value: unknown): RequestEnvApprovalOutput | null => {
  const parsed = typeof value === 'string' ? tryJson(value) : value;
  if (!parsed || typeof parsed !== 'object' || typeof (parsed as { outcome?: unknown }).outcome !== 'string') return null;
  return parsed as RequestEnvApprovalOutput;
};

/** How a scope reads on an answered card. `session` and `30d` are no longer offered, but an older answer can still carry them. */
export const SCOPE_LABELS: Record<EnvApprovalScope, string> = {
  once: 'Allowed once',
  chat: 'Allowed for this chat',
  session: 'Remembered until the daemon stops',
  '30d': 'Remembered for 30 days',
  until_revoked: 'Allowed until revoked',
};

/** The scopes the dropdown offers on Allow (LEN-3): this chat is the default; the two others are the owner's alternatives. */
export const ALLOW_CHOICES: readonly EnvApprovalScope[] = ['chat', 'once', 'until_revoked'];

const CHOICE_LABELS: Record<EnvApprovalScope, string> = {
  chat: 'for this chat',
  once: 'just this once',
  until_revoked: 'until I revoke it',
  session: 'until the daemon stops',
  '30d': 'for 30 days',
};

/**
 * The request in plain words (LEN-3): what the assistant wants to do and the
 * folder it does it in. The command line exactly as the machine froze it —
 * never re-quoted, never paraphrased.
 */
export function plainRequest(pending: PendingApprovalView): { headline: string; verb: string; what: string; folder: string } {
  const { request } = pending;
  const count = request.paths.length;
  const files = `${count} file${count === 1 ? '' : 's'}`;
  // `what` is the machine's own words: the command line exactly as frozen, never re-quoted or paraphrased.
  const [verb, what]: [string, string] =
    request.op === 'exec'
      ? ['run', [request.cmd ?? '', ...(request.args ?? [])].join(' ')]
      : request.op === 'pty_open'
        ? ['open', 'a terminal']
        : request.op === 'fs_write'
          ? ['write', files]
          : ['read', files];
  return { headline: `Your assistant wants to ${verb} ${what} in ${request.cwd} on this computer.`, verb, what, folder: request.cwd };
}

/**
 * One sentence on what allowing covers — the MACHINE's own word for it
 * (`coverage`), turned into a line the owner can decide on, that follows the
 * scope the owner has chosen: the main button remembers for THIS chat, so the
 * line must not say "from any chat". The programs are not listed here — the
 * wire carries the machine's word for the coverage, not the list — so the line
 * says where they are named: the command line above. `undefined` only for an
 * older server that sent none: then nothing is claimed.
 */
export function coverageSentence(coverage: ApprovalCoverage | undefined, scope: EnvApprovalScope = 'chat'): string | null {
  // What the chosen scope remembers. `null`: nothing is.
  const remembered = scope === 'chat' ? 'for this chat' : scope === 'until_revoked' ? 'until you revoke it' : null;
  switch (coverage) {
    case 'program':
      return remembered === null
        ? 'Allowing runs this once. Nothing is remembered, so the programs in this command line ask again.'
        : `Allowing also remembers the programs in this command line ${remembered}, so they run again without asking.`;
    case 'command':
      return remembered === null
        ? 'Allowing runs only this exact command line. Nothing is remembered — one byte different asks again.'
        : `Allowing remembers only this exact command line ${remembered} — one byte different asks again.`;
    case 'folder':
      return remembered === null
        ? 'Allowing runs this once. Nothing is remembered, so file operations in this folder ask again.'
        : `Allowing also remembers file operations in this folder ${remembered}.`;
    case 'file':
      return remembered === null
        ? 'Allowing covers only the files listed here. Nothing is remembered.'
        : `Allowing remembers only the files listed here ${remembered}.`;
    case 'never':
      return 'This is never remembered: you will be asked again next time.';
    default:
      return null;
  }
}

/** Why this request asks at all, given the computer's level — said only when the machine or the level gives a reason. */
export function askingWhy(pending: PendingApprovalView): string | null {
  if (pending.alwaysAsk !== undefined) {
    return `This command ${describeAlwaysAskCommand(pending.alwaysAsk)}. PageSpace always asks about it, whatever the access level.`;
  }
  if (pending.accessLevel === 'ask_me') return 'This computer is set to Ask me, so each new program waits for you.';
  // Full access, and it still asks: the request is marked for this assistant (LEN-14) or the computer's own policy asks.
  if (pending.accessLevel === 'full_access') return 'This computer is set to Full access, but this request is held for a click — an exception for this assistant, or the computer\u2019s own policy.';
  return null;
}

/** Exactly the lines `renderAskPrompt` prints on the daemon, as rows — the collapsed "Details" (identifiers, environment, limits). */
export function frozenRequestRows(pending: PendingApprovalView): Array<[string, string]> {
  const { request, principal } = pending;
  const rows: Array<[string, string]> = [
    ['principal', `user ${principal.userId}, session ${principal.sessionId}, conversation ${principal.conversationId}`],
    ['op', request.op],
  ];
  if (request.cmd !== undefined) rows.push(['command', [request.cmd, ...(request.args ?? [])].join(' ')]);
  rows.push(['cwd', request.cwd]);
  if (request.paths.length > 0) rows.push(['paths', request.paths.join(', ')]);
  const env = Object.entries(request.env).map(([name, value]) => `${name}=${value}`);
  rows.push(['env', env.length > 0 ? env.join(' ') : '(none)']);
  rows.push(['limits', `timeout ${request.timeoutMs} ms, output ${request.maxBytes} bytes${request.clamped ? ' (clamped to the machine policy)' : ''}`]);
  return rows;
}

/** The files of a pending write as the main view lists them: path, size, and the machine's reason where it has one (hardening A7). */
export function fileLines(pending: PendingApprovalView): string[] {
  return (pending.files ?? []).map((file) => {
    const mode = file.mode === null ? '' : `, mode ${file.mode.toString(8).padStart(4, '0')}`;
    const why = file.reason === null ? '' : ` — needs your approval: it ${describeSensitiveWrite(file.reason)}`;
    return `${file.path} (${file.bytes} bytes${mode})${why}`;
  });
}

function approvalPath(challengeId: string, envId: string | null) {
  const path = `/api/env-bridge/approvals/${encodeURIComponent(challengeId)}`;
  return envId ? `${path}?envId=${encodeURIComponent(envId)}` : path;
}

async function fetchPending(challengeId: string, envId: string | null): Promise<LoadState> {
  // Through the auth fetch helper (Codex P1 on #2583): it carries the session and the CSRF token the POST route requires; a raw fetch answered 403 CSRF_TOKEN_MISSING.
  const response = await fetchWithAuth(approvalPath(challengeId, envId), { method: 'GET' });
  if (response.ok) {
    const pending = (await response.json()) as PendingApprovalView;
    return { kind: 'loaded', pending };
  }
  const body = (await response.json().catch(() => ({}))) as { outcome?: string; error?: string };
  const outcome = body.outcome === 'not_owner' ? 'not_owner' : body.outcome === 'unknown' ? 'unknown' : 'expired';
  return { kind: 'gone', outcome, message: body.error ?? `The pending approval could not be loaded (${response.status}).` };
}

export function EnvApprovalCard({ part }: EnvApprovalCardProps) {
  const answerContext = useAskUserAnswerContext();
  const challengeId = useMemo(() => challengeIdOf(part.input), [part.input]);
  const envId = part.input && typeof part.input === 'object' && 'envId' in part.input && typeof part.input.envId === 'string'
    ? part.input.envId
    : null;
  const answered = useMemo(() => outputOf(part.output), [part.output]);
  const answerable = Boolean(answerContext && part.toolCallId && answerContext.answerableToolCallIds.has(part.toolCallId)) && part.state === 'input-available';

  const [load, setLoad] = useState<LoadState>({ kind: 'loading' });
  // Allow remembers for THIS chat by default (LEN-3); a request that can never be remembered is always once.
  const [scope, setScope] = useState<EnvApprovalScope>('chat');
  const [busy, setBusy] = useState<'allow' | 'deny' | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  // The machine did not use the last click and the server put the question back (LEN-17): it is still answerable.
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    if (answered !== null || challengeId === null) return;
    let cancelled = false;
    fetchPending(challengeId, envId)
      .then((state) => {
        if (!cancelled) setLoad(state);
      })
      .catch((error: unknown) => {
        if (!cancelled) setLoad({ kind: 'gone', outcome: 'unknown', message: error instanceof Error ? error.message : String(error) });
      });
    return () => {
      cancelled = true;
    };
  }, [challengeId, envId, answered]);

  const submit = (output: RequestEnvApprovalOutput) => {
    if (!answerContext || !part.toolCallId) return;
    answerContext.submitAnswers(part.toolCallId, output, REQUEST_ENV_APPROVAL_TOOL_NAME);
  };

  const decide = async (decision: 'allow' | 'deny') => {
    if (challengeId === null || busy !== null) return;
    setBusy(decision);
    setFailure(null);
    setNotice(null);
    try {
      // The decision and the scope are the whole of a click (LEN-1): nothing
      // is asked of the owner but being signed in.
      const neverRemembered = load.kind === 'loaded' && load.pending.coverage === 'never';
      const response = await fetchWithAuth(approvalPath(challengeId, load.kind === 'loaded' ? load.pending.envId : envId), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(decision === 'allow' ? { decision, scope: neverRemembered ? 'once' : scope } : { decision }),
      });
      const body = (await response.json().catch(() => null)) as EnvApprovalClickResponse | { error?: string; outcome?: string } | null;
      const outcome = body && typeof body === 'object' && typeof (body as { outcome?: unknown }).outcome === 'string' ? (body as RequestEnvApprovalOutput).outcome : 'failed';
      if (body && 'restored' in body && body.restored === true) {
        // Not the owner's final answer: the machine still holds the question, so the card keeps it
        // answerable and submits nothing. A grant that never reached the computer says so; a mismatch
        // can be retried; any other reason says what to do.
        setNotice(body.unreachable === true ? RESTORED_UNREACHABLE_NOTICE : body.outcome === 'mismatch' || !body.error ? RESTORED_MISMATCH_NOTICE : body.error);
        return;
      }
      const output: RequestEnvApprovalOutput = body && 'challengeId' in body && typeof body.challengeId === 'string' ? (body as RequestEnvApprovalOutput) : { challengeId, outcome, error: (body as { error?: string } | null)?.error ?? `HTTP ${response.status}` };
      submit(output);
    } catch (error: unknown) {
      setFailure(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(null);
    }
  };

  if (challengeId === null) {
    return (
      <div className="my-2 rounded-lg border border-destructive/40 bg-destructive/5 p-3 text-sm">
        <span className="font-medium">Approval request without a challenge id.</span> Nothing was sent to the machine.
      </div>
    );
  }

  if (answered !== null) {
    const ok = answered.outcome === 'allowed';
    const Icon = ok ? ShieldCheck : answered.outcome === 'denied' ? ShieldX : ShieldAlert;
    return (
      <div className={cn('my-2 rounded-lg border p-3 text-sm', ok ? 'border-emerald-500/40 bg-emerald-500/5' : 'border-muted bg-muted/30')} data-testid="env-approval-answered">
        <div className="flex items-center gap-2">
          <Icon className="h-4 w-4" aria-hidden />
          <span className="font-medium">
            {ok ? 'Approved and run on your machine' : answered.outcome === 'denied' ? 'Denied' : `Not run (${answered.outcome})`}
          </span>
          {answered.scope && ok ? <Badge variant="secondary">{SCOPE_LABELS[answered.scope]}</Badge> : null}
        </div>
        {ok && answered.exitCode !== undefined ? <div className="mt-1 text-xs text-muted-foreground">exit code {answered.exitCode}{answered.truncated ? ' · output truncated' : ''}</div> : null}
        {answered.error ? <div className="mt-1 text-xs text-muted-foreground">{answered.error}</div> : null}
      </div>
    );
  }

  const loaded = load.kind === 'loaded' ? load.pending : null;
  const levelLabel = loaded?.accessLevel == null ? 'local environment' : ACCESS_LEVEL_LABELS[loaded.accessLevel];
  const coverage = loaded?.coverage;
  const why = loaded ? askingWhy(loaded) : null;
  const files = loaded ? fileLines(loaded) : [];

  return (
    <div className="my-2 rounded-lg border border-amber-500/40 bg-amber-500/5 p-3 text-sm" data-testid="env-approval-card">
      <div className="flex items-center gap-2">
        <ShieldAlert className="h-4 w-4 text-amber-600" aria-hidden />
        <span className="font-medium">Your machine is asking for your approval</span>
        {/* The computer's access level (LEN-3, LEN-7): the same word the settings row and the Desktop dialog use — shown once the request is loaded. */}
        {loaded ? <Badge variant="outline" data-testid="env-approval-level">{levelLabel}</Badge> : null}
      </div>

      {load.kind === 'loading' ? <div className="mt-2 text-xs text-muted-foreground">Loading the request…</div> : null}
      {load.kind === 'gone' ? (
        <div className="mt-2 text-xs" data-testid="env-approval-gone">
          {load.message}
          {answerable ? (
            <div className="mt-2">
              <Button size="sm" variant="secondary" onClick={() => submit({ challengeId, outcome: load.outcome, error: load.message })}>
                Tell the assistant
              </Button>
            </div>
          ) : null}
        </div>
      ) : null}
      {loaded ? (
        <>
          {/* The main view (LEN-3): what, where, and what allowing covers. */}
          <p className="mt-2" data-testid="env-approval-summary">
            Your assistant wants to {plainRequest(loaded).verb}{' '}
            <code className="rounded bg-muted px-1 font-mono text-xs">{plainRequest(loaded).what}</code> in{' '}
            <code className="rounded bg-muted px-1 font-mono text-xs">{loaded.request.cwd}</code> on this computer.
          </p>
          {coverageSentence(coverage, scope) !== null ? (
            <p className="mt-1 text-xs text-muted-foreground" data-testid="env-approval-coverage">{coverageSentence(coverage, scope)}</p>
          ) : null}
          {files.length > 0 ? (
            <ul className="mt-2 space-y-0.5 font-mono text-xs" data-testid="env-approval-files">
              {files.map((line, index) => (
                <li key={index} className="break-all">{line}</li>
              ))}
            </ul>
          ) : null}
          {why ? <p className="mt-2 text-xs text-muted-foreground" data-testid="env-approval-why">{why}</p> : null}
          <p className="mt-2 text-xs text-muted-foreground">
            Allowing runs exactly this, as you, on your computer, with whatever it does once started; nothing else runs.
          </p>

          {/* The identifiers, environment and limits — the same rows the terminal prompt prints — collapsed (LEN-3). */}
          <details className="mt-2 text-xs" data-testid="env-approval-details">
            <summary className="cursor-pointer text-muted-foreground">Details</summary>
            <dl className="mt-1 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 font-mono text-xs" data-testid="env-approval-request">
              {frozenRequestRows(loaded).map(([label, value]) => (
                <React.Fragment key={label}>
                  <dt className="text-muted-foreground">{label}</dt>
                  <dd className="break-all whitespace-pre-wrap">{value}</dd>
                </React.Fragment>
              ))}
            </dl>
          </details>

          {answerable ? (
            <div className="mt-3 flex flex-wrap items-center gap-2">
              <Button size="sm" onClick={() => void decide('allow')} disabled={busy !== null} data-testid="env-approval-allow">
                {busy === 'allow' ? 'Sending…' : 'Allow'}
              </Button>
              {/* A request that can never be remembered (a terminal, the always-ask list) has nothing to choose. */}
              {coverage !== 'never' ? (
                <>
                  <label className="sr-only" htmlFor={`env-approval-scope-${part.toolCallId}`}>Remember for</label>
                  <select
                    id={`env-approval-scope-${part.toolCallId}`}
                    className="rounded border bg-background px-2 py-1 text-xs"
                    value={scope}
                    onChange={(event) => setScope(event.target.value as EnvApprovalScope)}
                    disabled={busy !== null}
                    data-testid="env-approval-scope"
                  >
                    {ALLOW_CHOICES.map((value) => (
                      <option key={value} value={value}>
                        {CHOICE_LABELS[value]}
                      </option>
                    ))}
                  </select>
                </>
              ) : null}
              <Button size="sm" variant="outline" onClick={() => void decide('deny')} disabled={busy !== null} data-testid="env-approval-deny">
                {busy === 'deny' ? 'Sending…' : 'Deny'}
              </Button>
            </div>
          ) : (
            <div className="mt-2 text-xs text-muted-foreground">Waiting for the machine owner.</div>
          )}
          {notice ? <div className="mt-2 text-xs text-muted-foreground" data-testid="env-approval-notice">{notice}</div> : null}
          {failure ? <div className="mt-2 text-xs text-destructive">{failure}</div> : null}
        </>
      ) : null}
    </div>
  );
}
