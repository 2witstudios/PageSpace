'use client';

import React, { memo, useState } from 'react';
import { KeyRound, ShieldCheck, ShieldAlert } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { ApiRequestError, post } from '@/lib/auth/auth-fetch';
import { runWebauthnStepUp } from '@/lib/auth/step-up-ceremony';
import { cn } from '@/lib/utils';
import type { ApprovalBody, CutText } from '@pagespace/lib/agent-accounts/render-approval-body';
import type { ApprovalMail, MailNote } from '@pagespace/lib/agent-accounts/render-approval-mail';

/** The server-rendered approval subject (ADR 0004 §3.3) — derived from the canonical request, never model text. */
export type HttpRequestApprovalSubject = {
  readonly headline?: string;
  /** The name a person gave the account being used; absent from requests made before it was recorded. */
  readonly account?: string;
  readonly origin?: string;
  readonly path?: string;
  readonly query?: readonly (readonly [string, string])[];
  readonly operation?: { readonly class?: string; readonly name?: string };
  readonly bodySha256?: string;
  readonly bodyBytes?: number;
  /** The body as the server rendered it; absent from requests made before it was recorded. */
  readonly body?: ApprovalBody;
  /** The email in a Gmail send or draft request, as the server decoded it. */
  readonly mail?: ApprovalMail;
  readonly headerNames?: readonly string[];
  /** An SSH command, verbatim: what the person approves running. */
  readonly command?: string;
  /** Its standard input, verbatim ('' = none): the approval covers it. */
  readonly stdin?: string;
  /** A website login (slice 4): the site and the account's username — never the password. */
  readonly login?: { readonly site: string; readonly username: string | null; /** Reusing a saved sign-in (slice 4c): nothing is typed. */ readonly saved?: boolean };
};

export type HttpRequestToolOutput = {
  readonly ok?: boolean;
  readonly accountId?: string;
  readonly status?: number;
  readonly body?: string | null;
  readonly bodyOmitted?: string | null;
  readonly truncated?: boolean;
  readonly redacted?: boolean;
  readonly error?: string;
  readonly message?: string;
  readonly rule?: string;
  readonly approval?: { readonly accountId: string; readonly requestDigest: string; readonly subject: HttpRequestApprovalSubject; readonly stepUp: boolean };
};

type HttpRequestRendererProps = {
  readonly method?: string;
  readonly url?: string;
  readonly output: HttpRequestToolOutput;
};

const count = (value: number) => value.toLocaleString('en-US');

/** What the request sends. It always says how much there is, and what is cut or hidden. */
function ApprovalBodyView({ body, bytes }: { readonly body: ApprovalBody | undefined; readonly bytes: number }) {
  if (body?.kind !== 'text') {
    const type = body === undefined || body.type === null ? '' : body.type;
    if (body?.kind === 'from_script') {
      return <div className="text-xs">This request came from a script. PageSpace can’t show its contents ({count(bytes)} bytes{type && `, ${type}`}). Approve only if you know what the script sends.</div>;
    }
    const why = body?.kind === 'binary' ? 'It is not plain text, so it can’t be shown.' : 'It is not shown here.';
    return <div className="text-xs">Body: {count(bytes)} bytes{type && ` (${type})`}. {why}</div>;
  }
  return (
    <div className="space-y-1">
      <div className="text-xs font-medium">Body ({body.type === null ? '' : `${body.type}, `}{count(bytes)} bytes):</div>
      <pre tabIndex={0} aria-label="Request body" className="text-xs font-mono whitespace-pre-wrap break-all rounded bg-background/60 border p-2 max-h-60 overflow-auto">{body.text}</pre>
      <CutNote value={body} />
    </div>
  );
}

const MAIL_NOTES: Readonly<Record<MailNote, string>> = {
  html_differs: 'This email has an HTML version, which most people will see instead of the text. Its source is shown here, and it may look different when opened.',
  other_version: 'Something listed under attachments may be shown to people as part of the email, or instead of its text.',
  several_texts: 'This email has more than one version of its text. They are shown one after another, but people see only one of them.',
  repeated_header: 'A field is given more than once. The recipient may see either one.',
  undecoded_header: 'A field or file name could not be read for certain. It may look different to the recipient.',
  undecoded_part: 'Part of this email could not be decoded and is not shown.',
  unshown_parts: 'This email has more parts than are shown here.',
  text_outside_parts: 'This email has extra text that is not shown here.',
  other_fields: 'The request has other settings that are not shown here.',
  in_thread: 'It joins an existing conversation.',
};

/** What is cut from a text, or hidden in it. */
function CutNote({ value }: { readonly value: CutText }) {
  return (
    <>
      {value.shownChars < value.totalChars && <div className="text-xs font-medium">Showing the first {count(value.shownChars)} of {count(value.totalChars)} characters. The rest is sent too.</div>}
      {value.redacted && <div className="text-xs font-medium">Some values that look like keys or passwords are hidden here. They are sent as written.</div>}
    </>
  );
}

function MailText({ label, value }: { readonly label: string; readonly value: CutText }) {
  return (
    <div className="space-y-1">
      <div className="text-xs font-medium">{label}:</div>
      <pre tabIndex={0} aria-label={label} className="text-xs font-mono whitespace-pre-wrap break-all rounded bg-background/60 border p-2 max-h-60 overflow-auto">{value.text}</pre>
      <CutNote value={value} />
    </div>
  );
}

/** An email, read from the request itself. The encoded request stays one press away. */
function ApprovalMailView({ mail, body, bytes }: { readonly mail: ApprovalMail; readonly body: ApprovalBody | undefined; readonly bytes: number }) {
  if (mail.kind !== 'message') {
    return (
      <div className="space-y-2">
        <div className="text-xs font-medium">
          {mail.kind === 'saved_draft'
            ? 'This sends a draft that is already saved in Gmail. The request does not hold the email, so it can’t be shown. Read the draft in Gmail before you approve.'
            : 'This email could not be decoded, so this card can’t show what it says or who gets it. The request is shown as it is sent.'}
        </div>
        <ApprovalBodyView body={body} bytes={bytes} />
      </div>
    );
  }
  return (
    <div className="space-y-2">
      <div className="text-xs font-medium">{mail.draft ? 'This saves a draft. It does not send it.' : 'This sends an email.'}</div>
      {mail.fields.map(({ name, value }, index) => (
        <div key={`${name}-${index}`} className="text-xs break-words">
          <span className="font-medium">{name}:</span> <span className="break-all">{value.text}</span>
          <CutNote value={value} />
        </div>
      ))}
      {mail.text !== null && <MailText label="Text" value={mail.text} />}
      {mail.html !== null && <MailText label="HTML version" value={mail.html} />}
      {mail.text === null && mail.html === null && <div className="text-xs">No text is shown for this email.</div>}
      {mail.attachments.length > 0 && (
        <div className="text-xs">
          <div className="font-medium">Attachments (their contents are not shown):</div>
          <ul>
            {mail.attachments.map(({ name, type, bytes: size }, index) => (
              <li key={index} className="break-all">{name?.text ?? 'Unnamed'} ({type.text}, {size === null ? 'size unknown' : `${count(size)} bytes`}){name !== null && <CutNote value={name} />}<CutNote value={type} /></li>
            ))}
          </ul>
        </div>
      )}
      {mail.notes.map((note) => <div key={note} className="text-xs font-medium">{MAIL_NOTES[note]}</div>)}
      {mail.otherHeaders !== null && <div className="text-xs font-medium break-all">It also has headers whose values are not shown: {mail.otherHeaders.text}.<CutNote value={mail.otherHeaders} /></div>}
      <details className="text-xs">
        <summary className="cursor-pointer">Show the request as it is sent</summary>
        <ApprovalBodyView body={body} bytes={bytes} />
      </details>
    </div>
  );
}

/** The approval card: a person approves THIS exact request (its digest) once, from their own session. */
export function AccountApprovalCard({ approval }: { readonly approval: NonNullable<HttpRequestToolOutput['approval']> }) {
  const [state, setState] = useState<'idle' | 'sending' | 'approved' | 'failed' | 'closed'>('idle');
  const [problem, setProblem] = useState('');
  /** The approval was sent and no clear answer came back: the server may hold it. */
  const [unconfirmed, setUnconfirmed] = useState(false);
  const { subject } = approval;
  const fail = (sentence: string) => {
    setProblem(sentence);
    setState('failed');
  };
  const approve = async () => {
    setState('sending');
    const body: Record<string, string> = { accountId: approval.accountId, requestDigest: approval.requestDigest };
    if (approval.stepUp) {
      try {
        // Passkey only here: a magic link would leave this chat, and the request must be repeated anyway.
        body.stepUpToken = await runWebauthnStepUp({ action: 'agent_account_approve', accountId: approval.accountId, requestDigest: approval.requestDigest });
      } catch {
        return fail('Could not confirm it is you (a passkey is needed for this one).');
      }
    }
    try {
      await post('/api/agent-accounts/approvals', body);
      setState('approved');
    } catch (error) {
      // 404: the server's one answer for an account that is gone and one this person may not use.
      if (error instanceof ApiRequestError && error.status === 404) return fail('This attempt was not approved: you can’t use this account, or it no longer exists.');
      // Only a refusal (or a server with no account service) says for certain that nothing was recorded; a lost or broken answer does not.
      if (error instanceof ApiRequestError && (error.message === 'not_configured' || (error.status >= 400 && error.status < 500))) return fail('This attempt was refused and approved nothing new.');
      setUnconfirmed(true);
      fail('Could not confirm the approval. It may have been recorded. Check whether the agent has already done it before approving again.');
    }
  };
  if (state === 'closed') {
    return (
      <div className="flex items-center gap-2 rounded-lg border bg-card p-3 my-2 text-xs text-muted-foreground">
        <div role="status" className="min-w-0 flex-1 space-y-1">
          <div>{unconfirmed ? 'Closed. Your approval could not be confirmed; it may have been recorded.' : 'Card closed. Closing sends nothing: the agent has not been told, and an earlier approval is not cancelled.'}</div>
          <div className={cn('truncate', subject.command !== undefined && 'font-mono')}>{subject.command ?? subject.headline}</div>
        </div>
        <Button size="sm" variant="ghost" onClick={() => setState(problem === '' ? 'idle' : 'failed')}>
          Show again
        </Button>
      </div>
    );
  }
  return (
    <div className="rounded-lg border border-amber-300/60 bg-amber-50/60 dark:bg-amber-950/20 p-3 my-2 space-y-2">
      <div className="flex items-center gap-2 text-sm font-medium">
        <ShieldAlert className="h-4 w-4 text-amber-600" />
        {subject.login?.saved === true ? 'Reuse your saved sign-in?' : subject.login !== undefined ? 'Approve this sign-in?' : subject.command !== undefined ? 'Approve this command?' : 'Approve this request?'}
      </div>
      {subject.headline && <div className="text-xs">{subject.headline}</div>}
      {subject.account && <div className="text-xs break-words">Account: {subject.account}</div>}
      {subject.login !== undefined ? (
        <div className="text-xs font-mono break-all">
          {subject.login.username === null ? subject.login.site : `${subject.login.username}@${subject.login.site}`}
        </div>
      ) : subject.command !== undefined ? (
        <>
          <pre className="text-xs font-mono whitespace-pre-wrap break-all rounded bg-background/60 border p-2">{subject.command}</pre>
          {subject.stdin ? (
            <div className="space-y-1">
              <div className="text-xs font-medium">With this input:</div>
              <pre className="text-xs font-mono whitespace-pre-wrap break-all rounded bg-background/60 border p-2 max-h-60 overflow-auto">{subject.stdin}</pre>
            </div>
          ) : null}
        </>
      ) : (
        <div className="text-xs font-mono break-all">
          {subject.origin}
          {subject.path}
        </div>
      )}
      {subject.query && subject.query.length > 0 && (
        <ul className="text-xs font-mono">
          {subject.query.map(([name, value], index) => (
            <li key={`${name}-${index}`}>
              {name} = {value}
            </li>
          ))}
        </ul>
      )}
      {subject.command === undefined && subject.login === undefined && subject.bodyBytes ? (
        subject.mail === undefined ? <ApprovalBodyView body={subject.body} bytes={subject.bodyBytes} /> : <ApprovalMailView mail={subject.mail} body={subject.body} bytes={subject.bodyBytes} />
      ) : null}
      <div className="text-xs text-muted-foreground">
        {subject.login?.saved === true
          ? 'The agent’s isolated browser is signed in again from the sign-in you saved earlier; nothing is typed, and the agent never sees it. Once signed in, the agent can act on the site as this account. Approving allows this one reuse.'
          : subject.login !== undefined
          ? 'The agent’s isolated browser types the password into this site’s sign-in form itself; the agent never sees it, and it is typed on this site only. Once signed in, the agent can act on the site as this account. Approving allows this one sign-in.'
          : subject.command !== undefined
            ? 'PageSpace’s credential service runs it with the account’s key, on that server only; the agent never sees the key. Approving allows this exact command once.'
            : 'The account’s key is added by PageSpace’s credential service; the agent never sees it. Approving allows this one request once.'}
      </div>
      {approval.stepUp && state !== 'approved' && (
        <div className="text-xs text-muted-foreground">{subject.login !== undefined ? 'Signing in gives the agent this account on the site, so approving asks for your passkey.' : 'This one grants someone else access, so approving asks for your passkey.'}</div>
      )}
      {state === 'approved' ? (
        <div className="flex items-center gap-1 text-xs text-green-700 dark:text-green-400">
          <ShieldCheck className="h-3.5 w-3.5" /> {subject.login !== undefined ? 'Approved. Ask the agent to sign in again.' : 'Approved. Ask the agent to send the same request again.'}
        </div>
      ) : (
        <div className="flex items-center gap-2">
          <Button size="sm" onClick={approve} disabled={state === 'sending'}>
            Approve once
          </Button>
          <Button size="sm" variant="ghost" onClick={() => setState('closed')} disabled={state === 'sending'}>
            Close without approving
          </Button>
          {state === 'failed' && <span className="text-xs text-destructive">{problem}</span>}
        </div>
      )}
    </div>
  );
}

/**
 * HttpRequestRenderer — the result of an `http_request` call made with an agent account (G2).
 * Shows the filtered response the plane released, an approval card when a person must approve the
 * exact request, or the refusal's guidance. Never shows a credential: none is ever in the result.
 */
export const HttpRequestRenderer: React.FC<HttpRequestRendererProps> = memo(function HttpRequestRenderer({ method, url, output }) {
  if (output.error === 'approval_required' && output.approval) return <AccountApprovalCard approval={output.approval} />;
  const ok = output.ok === true;
  return (
    <div className="rounded-lg border bg-card overflow-hidden my-2 shadow-sm">
      <div className="flex items-center gap-2 px-3 py-2 border-b text-xs">
        <KeyRound className="h-3.5 w-3.5 text-muted-foreground" />
        <span className="font-semibold">{method}</span>
        <span className="font-mono truncate">{url}</span>
        {ok && <span className={cn('ml-auto rounded px-1.5 py-0.5', (output.status ?? 0) < 400 ? 'bg-green-100 dark:bg-green-900/40' : 'bg-red-100 dark:bg-red-900/40')}>{output.status}</span>}
      </div>
      {ok ? (
        <div className="p-3 space-y-1">
          {output.body ? <pre className="text-xs whitespace-pre-wrap break-all max-h-72 overflow-auto">{output.body}</pre> : <div className="text-xs text-muted-foreground">{output.bodyOmitted === 'binary' ? 'Binary response (not shown).' : 'Empty response.'}</div>}
          {(output.truncated || output.redacted) && (
            <div className="text-xs text-muted-foreground">
              {output.truncated ? 'Response truncated. ' : ''}
              {output.redacted ? 'Credential-like values were removed.' : ''}
            </div>
          )}
        </div>
      ) : (
        <div className="p-3 text-xs text-muted-foreground">
          {output.message ?? 'The request was not completed.'}
          {output.rule ? ` (${output.rule})` : ''}
        </div>
      )}
    </div>
  );
});

export type SshCommandToolOutput = {
  readonly ok?: boolean;
  readonly exitCode?: number | null;
  readonly signal?: string | null;
  readonly stdout?: string;
  readonly stderr?: string;
  readonly truncated?: boolean;
  readonly redacted?: boolean;
  readonly error?: string;
  readonly message?: string;
  readonly approval?: HttpRequestToolOutput['approval'];
};

/** SshCommandRenderer — an `ssh_exec` call (slice 5): the approval card, the command's output and exit code, or the refusal's guidance. */
export const SshCommandRenderer: React.FC<{ readonly command?: string; readonly output: SshCommandToolOutput }> = memo(function SshCommandRenderer({ command, output }) {
  if (output.error === 'approval_required' && output.approval) return <AccountApprovalCard approval={output.approval} />;
  const ok = output.ok === true;
  return (
    <div className="rounded-lg border bg-card overflow-hidden my-2 shadow-sm">
      <div className="flex items-center gap-2 px-3 py-2 border-b text-xs">
        <KeyRound className="h-3.5 w-3.5 text-muted-foreground" />
        <span className="font-mono truncate">$ {command}</span>
        {ok && <span className={cn('ml-auto rounded px-1.5 py-0.5', output.exitCode === 0 ? 'bg-green-100 dark:bg-green-900/40' : 'bg-red-100 dark:bg-red-900/40')}>exit {output.exitCode ?? output.signal ?? '?'}</span>}
      </div>
      {ok ? (
        <div className="p-3 space-y-1">
          {output.stdout ? <pre className="text-xs whitespace-pre-wrap break-all max-h-72 overflow-auto">{output.stdout}</pre> : null}
          {output.stderr ? <pre className="text-xs whitespace-pre-wrap break-all max-h-40 overflow-auto text-amber-700 dark:text-amber-400">{output.stderr}</pre> : null}
          {!output.stdout && !output.stderr && <div className="text-xs text-muted-foreground">No output.</div>}
          {(output.truncated || output.redacted) && (
            <div className="text-xs text-muted-foreground">
              {output.truncated ? 'Output truncated. ' : ''}
              {output.redacted ? 'Credential-like values were removed.' : ''}
            </div>
          )}
        </div>
      ) : (
        <div className="p-3 text-xs text-muted-foreground">{output.message ?? 'The command did not run.'}</div>
      )}
    </div>
  );
});

export type BrowserLoginToolOutput = {
  readonly ok?: boolean;
  readonly site?: string;
  readonly page?: { readonly url?: string; readonly title?: string };
  readonly filled?: { readonly username?: boolean; readonly password?: boolean; readonly totp?: boolean };
  /** Signed in from a saved sign-in (slice 4c): nothing was typed. */
  readonly restored?: boolean;
  /** Until when the sign-in is saved for you; null when it was not saved. */
  readonly signedInUntil?: number | null;
  readonly error?: string;
  readonly message?: string;
  readonly approval?: HttpRequestToolOutput['approval'];
};

/**
 * BrowserLoginRenderer — a `browser_login` call (slice 4): the approval card, where the browser ended up and
 * which fields it filled, or the refusal's guidance. There is no password to show: none is ever in the result.
 */
export const BrowserLoginRenderer: React.FC<{ readonly origin?: string; readonly output: BrowserLoginToolOutput }> = memo(function BrowserLoginRenderer({ origin, output }) {
  if (output.error === 'approval_required' && output.approval) return <AccountApprovalCard approval={output.approval} />;
  const ok = output.ok === true;
  const site = output.site ?? origin?.replace(/^https:\/\//, '');
  const filled = output.filled === undefined ? [] : [output.filled.username && 'username', output.filled.password && 'password', output.filled.totp && 'authenticator code'].filter((part): part is string => typeof part === 'string');
  return (
    <div className="rounded-lg border bg-card overflow-hidden my-2 shadow-sm">
      <div className="flex items-center gap-2 px-3 py-2 border-b text-xs">
        <KeyRound className="h-3.5 w-3.5 text-muted-foreground" />
        <span className="font-semibold">Sign in</span>
        <span className="font-mono truncate">{site}</span>
        {ok && <span className="ml-auto rounded px-1.5 py-0.5 bg-green-100 dark:bg-green-900/40">{output.restored === true ? 'restored' : 'submitted'}</span>}
      </div>
      <div className="p-3 text-xs text-muted-foreground space-y-1">
        {ok ? (
          <>
            {output.restored === true ? (
              <div>Signed in from your saved sign-in; nothing was typed. The agent never saw it.</div>
            ) : (
              <div>Filled {filled.length > 0 ? filled.join(', ') : 'nothing'} and submitted the form. The agent never saw the password.</div>
            )}
            {typeof output.signedInUntil === 'number' ? <div>Signed in until {new Date(output.signedInUntil).toLocaleDateString(undefined, { dateStyle: 'medium' })}.</div> : null}
            {output.page?.title ? <div className="truncate">Now on: {output.page.title}</div> : null}
          </>
        ) : (
          <div>{output.message ?? (typeof output.error === 'string' && output.error.length > 0 ? output.error : 'The sign-in did not happen.')}</div>
        )}
      </div>
    </div>
  );
});
