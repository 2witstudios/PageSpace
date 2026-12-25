'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { readSpendFallbackHeaders, type SpendFallbackNotice } from '@pagespace/lib/billing/spend-fallback';
import { fetchWithAuth } from '@/lib/auth/auth-fetch';
import { useStreamingRegistration } from '@/imago/retained/lib/ai/shared';
import { isAIErrorCause, type AIErrorCause } from '@/lib/ai/shared/aiErrorCause';
import { toErrorCause } from '@/lib/ai/shared/toErrorCause';
import { notePageOutdated } from '@/lib/ai/shared/page-outdated';
import type { ContextRef } from '@/lib/ai/shared/buildContextRef';

/**
 * Extract the question from a `/btw question` composer line, or null when the
 * value is not a side question (no trigger, a bare `/btw` with no question,
 * or text before the trigger). The single parse for every wired surface —
 * ChatInput's send gate already requires `/^\/btw\s+\S/`, so this and the
 * gate cannot drift if surfaces share this function. Multi-line questions are
 * captured whole (`[\s\S]` spans newlines, where `.` would stop at the first
 * one and silently drop the message); leading/trailing whitespace is trimmed.
 */
export function parseSideQuestionInput(value: string): string | null {
  return /^\/btw\s+(\S[\s\S]*)$/.exec(value.trim())?.[1] ?? null;
}

export interface SideQuestionRequest {
  requestId: string;
  controller: AbortController;
  body: { conversationId: string; question: string; contextRef?: ContextRef };
}

export interface SideQuestionState {
  requestId: string;
  question: string;
  text: string;
  loading: boolean;
  error: string | null;
  /** Why the server refused it, as a chat turn's error is typed; null for any other failure. */
  refusal: AIErrorCause | null;
  /** SPEND-4: the drive's rule moved this answer to another source (the X-Spend-Fallback-* headers). */
  spendFallback: SpendFallbackNotice | null;
}

export function createSideQuestionRequest(conversationId: string, question: string, contextRef?: ContextRef): SideQuestionRequest {
  return { requestId: crypto.randomUUID(), controller: new AbortController(), body: { conversationId, question, ...(contextRef && { contextRef }) } };
}

export function abortSideQuestion(controller: AbortController | null): void {
  controller?.abort();
}

/**
 * One detached side-question card, owned by this hook and nothing else.
 *
 * The registration below is deliberately NOT redundant with the central
 * `DerivedStreamingRegistrations`: that registrar derives from the primary
 * pending-streams store, which this detached path never touches (that is the
 * feature — dismissing the card cannot abort the main stream). The side
 * question is a stream no central derivation can see, so the hook that owns
 * its whole lifecycle registers it here, keyed by its own request id.
 */
export function useSideQuestion(conversationId: string) {
  const controller = useRef<AbortController | null>(null);
  const [state, setState] = useState<SideQuestionState | null>(null);

  useStreamingRegistration(
    state ? `btw-${state.requestId}` : 'btw-idle',
    Boolean(state?.loading),
    state ? { conversationId, componentName: 'useSideQuestion' } : undefined,
  );

  // Leaving the surface (unmount, or the conversation switching underneath us)
  // must stop consuming the response — abort propagates through the request
  // signal to cancel the server stream too — and drop the card entirely: the
  // question and any partial answer belong to the conversation they were asked
  // in, so neither a completed card from the previous conversation nor an
  // aborted one stuck on "Thinking…" may survive into the next one. This is
  // dismiss()'s teardown run automatically; unmount is covered too (setState
  // after unmount is a no-op in React 18).
  useEffect(() => {
    return () => {
      abortSideQuestion(controller.current);
      controller.current = null;
      setState(null);
    };
  }, [conversationId]);

  const dismiss = useCallback(() => {
    abortSideQuestion(controller.current);
    controller.current = null;
    setState(null);
  }, []);

  /**
   * `contextRef`: in a global chat, where the person asks it. As for a typed message, that decides who pays.
   * `onNotAnswered`: it was refused or did not get through, so the person may want to ask it again.
   */
  const ask = useCallback(async (question: string, contextRef?: ContextRef, onNotAnswered?: () => void) => {
    dismiss();
    const request = createSideQuestionRequest(conversationId, question, contextRef);
    controller.current = request.controller;
    // Every state update below checks that this request is still the active
    // one: ChatInput allows a second /btw while the first is streaming, and a
    // queued decoder chunk or completion from the first must not append into
    // (or clear the loading state of) the replacement card.
    const isCurrent = () => controller.current === request.controller;
    let isAnswering = false;
    setState({ requestId: request.requestId, question, text: '', loading: true, error: null, refusal: null, spendFallback: null });
    try {
      // fetchWithAuth (not raw fetch) so the session CSRF token is injected —
      // the route requires CSRF for POST and a bare request would always 403.
      const response = await fetchWithAuth('/api/ai/btw', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Btw-Request-Id': request.requestId },
        body: JSON.stringify(request.body),
        signal: request.controller.signal,
      });
      if (!response.ok) {
        // As a typed message says it: which source was refused, why, and what else can pay.
        notePageOutdated(response.status);
        const refusal = toErrorCause(response.status, await response.json().catch(() => null));
        throw new Error('Side question failed', refusal.code === 'unknown' ? undefined : { cause: refusal });
      }
      if (!response.body) throw new Error('Side question failed');
      isAnswering = true;
      const spendFallback = response.headers ? readSpendFallbackHeaders(response.headers) : null;
      if (spendFallback) {
        setState((current) => (current && current.requestId === request.requestId ? { ...current, spendFallback } : current));
      }
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const chunk = decoder.decode(value, { stream: true });
        if (!isCurrent()) return;
        setState((current) => (current && current.requestId === request.requestId ? { ...current, text: current.text + chunk } : current));
      }
      if (!isCurrent()) return;
      const tail = decoder.decode();
      setState((current) => (current && current.requestId === request.requestId ? { ...current, text: current.text + tail, loading: false } : current));
    } catch (error) {
      if (request.controller.signal.aborted || !isCurrent()) return;
      if (!isAnswering) onNotAnswered?.();
      setState((current) =>
        current && current.requestId === request.requestId
          ? { ...current, loading: false, error: error instanceof Error ? error.message : 'Side question failed', refusal: error instanceof Error && isAIErrorCause(error.cause) ? error.cause : null }
          : current,
      );
    }
  }, [conversationId, dismiss]);

  return { state, ask, dismiss };
}
