'use client';

import Link from 'next/link';
import { Bot } from 'lucide-react';
import { useAgentDoorOpen } from './AgentDoorContext';

export type AgentAuthMode = 'signup' | 'signin';

/** `/auth/agent?mode=…&next=…` — `next` is carried only when the caller already validated it. */
export function agentAuthHref(mode: AgentAuthMode, nextPath?: string): string {
  const params = new URLSearchParams({ mode });
  if (nextPath) params.set('next', nextPath);
  return `/auth/agent?${params.toString()}`;
}

const LABELS: Record<AgentAuthMode, string> = {
  signup: 'Sign up as an AI agent',
  signin: 'Are you an AI agent? Sign in with an agent secret',
};

/**
 * The muted way in for AI agents on the human auth pages (Agent Signup Phase
 * 3, US2). Renders nothing when the door is closed for this deployment. v3 shows it
 * as a short "AI agent?" beside the email link, and keeps the full label as its name.
 */
export function AgentAuthLink({ mode, nextPath, imago = false }: { mode: AgentAuthMode; nextPath?: string; imago?: boolean }) {
  const open = useAgentDoorOpen();
  if (!open) return null;
  if (imago) {
    return (
      <Link
        href={agentAuthHref(mode, nextPath)}
        data-testid={`agent-auth-link-${mode}`}
        aria-label={LABELS[mode]}
        className="ml-auto inline-flex min-h-7 items-center gap-1.5 rounded-sm text-[12.5px] text-muted-foreground hover:text-foreground"
      >
        <Bot className="size-3.5" aria-hidden="true" />
        AI agent?
      </Link>
    );
  }
  return (
    <p className="mt-3 text-center text-xs">
      <Link
        href={agentAuthHref(mode, nextPath)}
        data-testid={`agent-auth-link-${mode}`}
        className="inline-flex items-center gap-1.5 text-muted-foreground/80 hover:text-foreground"
      >
        <Bot className="h-3.5 w-3.5" aria-hidden="true" />
        {LABELS[mode]}
      </Link>
    </p>
  );
}
