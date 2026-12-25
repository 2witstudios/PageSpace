'use client';

import { useState } from 'react';
import { post } from '@/lib/auth/auth-fetch';
import {
  V3_BODY,
  V3_ERROR_TEXT,
  V3_HEADING,
  V3_PRIMARY_BUTTON,
  V3_SECONDARY_BUTTON,
} from '@/components/auth/auth-v3-styles';

interface VerifyResponse {
  userCode: string;
  agent: { name: string; createdAt: string; source: string | null };
}

type Step =
  | { name: 'entry' }
  | { name: 'consent'; data: VerifyResponse }
  | { name: 'done'; action: 'approve' | 'deny'; agentName: string };

interface ClaimFlowProps {
  initialUserCode: string;
}

/** The HTTP status an `ApiRequestError` carries; read structurally so a mocked fetch layer works too. */
function statusOf(error: unknown): number | null {
  if (typeof error !== 'object' || error === null || !('status' in error)) return null;
  return typeof error.status === 'number' ? error.status : null;
}

function formatCreated(iso: string): string {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? iso : date.toLocaleDateString(undefined, { year: 'numeric', month: 'long', day: 'numeric' });
}

/**
 * The agent-claim screen (ADR 0008, Agent Signup Phase 4), mirroring
 * ActivateFlow: enter code → verify (session-gated, rate-limited) → a consent
 * that names the agent and says plainly that the human will pay for its AI
 * usage → approve/deny (CSRF-protected) → confirmation. Every step re-hits the
 * server; nothing here is trusted client-side state.
 */
export function ClaimFlow({ initialUserCode }: ClaimFlowProps) {
  const [userCode, setUserCode] = useState(initialUserCode);
  const [step, setStep] = useState<Step>({ name: 'entry' });
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function verify() {
    setIsSubmitting(true);
    setError(null);
    try {
      const data = await post<VerifyResponse>('/api/agent/claim/verify', { userCode });
      setStep({ name: 'consent', data });
    } catch (verifyError) {
      setError(
        statusOf(verifyError) === 403
          ? 'Only a person can claim an agent. Sign in with your own account.'
          : 'That code is invalid or has expired.',
      );
    } finally {
      setIsSubmitting(false);
    }
  }

  async function decide(action: 'approve' | 'deny', data: VerifyResponse) {
    setIsSubmitting(true);
    setError(null);
    try {
      await post('/api/agent/claim/decision', { userCode: data.userCode, action });
      setStep({ name: 'done', action, agentName: data.agent.name });
    } catch {
      setError('Something went wrong. Please try again.');
    } finally {
      setIsSubmitting(false);
    }
  }

  if (step.name === 'done') {
    const claimed = step.action === 'approve';
    const heading = claimed ? 'Agent claimed' : 'Not claimed';
    const message = claimed
      ? `You now own ${step.agentName}. Its AI usage is billed to you from now on. Manage it in Settings → Agents.`
      : 'The agent was not claimed. You may close this window.';
    return (
      <div>
        <h1 className={V3_HEADING}>{heading}</h1>
        <p className={V3_BODY}>{message}</p>
      </div>
    );
  }

  if (step.name === 'consent') {
    const { data } = step;
    const rowClass = 'flex justify-between gap-4 px-3.5 py-3 text-[13.5px] text-foreground';
    return (
      <div>
        <h1 className={V3_HEADING}>Claim this agent</h1>
        <dl className="mt-6 overflow-hidden rounded-xl border border-border bg-background divide-y">
          <div className={rowClass}>
            <dt className="shrink-0 text-muted-foreground">Name</dt>
            <dd className="font-medium">{data.agent.name}</dd>
          </div>
          <div className={rowClass}>
            <dt className="shrink-0 text-muted-foreground">Created</dt>
            <dd>{formatCreated(data.agent.createdAt)}</dd>
          </div>
          <div className={rowClass}>
            <dt className="shrink-0 text-muted-foreground">Source</dt>
            <dd>{data.agent.source ?? 'Not stated'}</dd>
          </div>
        </dl>
        <p className={V3_BODY}>
          <strong>You will pay for its AI usage.</strong> Once you claim it, every AI call this agent makes is billed to
          your account at your plan. The agent keeps its own identity, drives and keys; you can revoke or unlink it any
          time from Settings → Agents.
        </p>
        {error && <p className={V3_ERROR_TEXT}>{error}</p>}
        <div className="mt-6 flex flex-col gap-3">
          <button
            type="button"
            disabled={isSubmitting}
            onClick={() => decide('approve', data)}
            className={V3_PRIMARY_BUTTON}
          >
            Claim and pay
          </button>
          <button
            type="button"
            disabled={isSubmitting}
            onClick={() => decide('deny', data)}
            className={V3_SECONDARY_BUTTON}
          >
            Deny
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="flex flex-col">
      <h1 className={V3_HEADING}>Claim an agent</h1>
      <p className={V3_BODY}>Enter the code your AI agent gave you. You will be asked to confirm before anything changes.</p>
      <label htmlFor="claim-user-code" className="mt-6 block text-sm font-medium">
        Agent code
      </label>
      <input
        id="claim-user-code"
        type="text"
        autoCapitalize="characters"
        autoComplete="off"
        value={userCode}
        onChange={(e) => setUserCode(e.target.value)}
        placeholder="XXXX-XXXX"
        className="mt-2 h-10 w-full rounded-[10px] border border-border bg-background px-3 font-mono text-sm uppercase tracking-[0.08em]"
      />
      {error && <p role="alert" className={V3_ERROR_TEXT}>{error}</p>}
      <button
        type="button"
        disabled={isSubmitting || userCode.trim().length === 0}
        onClick={verify}
        className={`mt-6 ${V3_PRIMARY_BUTTON}`}
      >
        Continue
      </button>
    </div>
  );
}
