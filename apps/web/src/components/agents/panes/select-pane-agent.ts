/**
 * What switching a chat pane's agent, via the pane bar's `AISelector`, means —
 * a pure decision so the branch never lives inline in `AgentPanes`.
 *
 * A two-way question, checked in order:
 *
 * 1. Does the picked agent already have an open conversation SOMEWHERE in the
 *    session (another pane, or no pane at all)? → `focus-existing` — show
 *    THAT SAME conversation here, replacing this pane's current one (no mint
 *    needed — the id already exists). This never steals focus to the other
 *    pane, it brings the conversation here — even if another pane also shows
 *    it, this one just gets its own view of the same conversation.
 * 2. Otherwise → `mint` — nothing exists yet anywhere.
 *
 * `focus-existing` still runs the outgoing conversation through the same
 * replace-and-close path a mint does (`AgentPanes.tsx`'s `handleSwitchAgent`,
 * via `assignPane` + `closeReplacedConversation`) — the pane's previous
 * conversation gets closed unless another pane still shows it, which is the
 * fix for panes silently accumulating stray sidebar rows. Once you leave an
 * agent, returning to it is a fresh mint (or, deliberately, a re-open via
 * History) — not a free rewind, because the outgoing conversation was closed,
 * not preserved anywhere.
 */

import { findOpenForAgent, mostRecentlyActive, type SessionConversationSummary } from './workspace-conversations';

export type { SessionConversationSummary };

export type SelectPaneAgentDecision =
  | { action: 'noop' }
  | { action: 'focus-existing'; conversationId: string; agentPageId: string | null }
  | { action: 'mint' };

/** Whether a chat with `agentPageId` is one with the picked agent. Imago is one agent: its own page and no page mean the same pick. */
export function isPickedAgent(picked: string | null, agentPageId: string | null, imagoPageId: string | null): boolean {
  const agentOf = (id: string | null) => (id === imagoPageId ? null : id);
  return agentOf(agentPageId) === agentOf(picked);
}

export function selectPaneAgent(params: {
  /** Every open conversation in the session. */
  sessionConversations: readonly SessionConversationSummary[];
  /** The agent the pane bar's dropdown was switched to. */
  selectedAgentPageId: string | null;
  /** The pane's agent right now. */
  currentAgentPageId: string | null;
  /** The person's own Imago page; see {@link isPickedAgent}. */
  imagoPageId: string | null;
}): SelectPaneAgentDecision {
  const { sessionConversations, selectedAgentPageId, currentAgentPageId, imagoPageId } = params;
  if (isPickedAgent(selectedAgentPageId, currentAgentPageId, imagoPageId)) return { action: 'noop' };

  const kinds = isPickedAgent(selectedAgentPageId, null, imagoPageId) ? [...new Set([null, imagoPageId])] : [selectedAgentPageId];
  const open = kinds.flatMap((agentPageId) => findOpenForAgent(sessionConversations, agentPageId) ?? []);
  const existing = open.length === 0 ? undefined : mostRecentlyActive(open);
  if (existing !== undefined) {
    return { action: 'focus-existing', conversationId: existing.conversationId, agentPageId: existing.agentPageId };
  }

  return { action: 'mint' };
}
