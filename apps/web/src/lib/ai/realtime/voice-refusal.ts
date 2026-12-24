/**
 * What a refused voice call or read-aloud tells the person, and with which status. Nothing was started or charged.
 */
import type { SpendRefusal } from '@pagespace/lib/billing/credit-gate';
import { spendRefusalCopy } from '@pagespace/lib/billing/spend-refusal-copy';
import type { SpendSourceKind } from '@pagespace/lib/billing/wallet-core';
import type { VoiceSpend } from './voice-spend';

type UnplacedReason = Extract<VoiceSpend, { kind: 'refused' }>['reason'];

/** A chat whose agent this person can't open, or that no longer has one. */
export const AGENT_UNAVAILABLE_REFUSAL = {
  status: 403,
  message: "This chat's agent can't be opened with your access, so voice can't be used here. Nothing was charged.",
} as const;

const UNPLACED: Record<UnplacedReason, { status: number; message: string | null }> = {
  voice_conversation_forbidden: { status: 403, message: 'You do not have access to this conversation.' },
  voice_agent_unavailable: AGENT_UNAVAILABLE_REFUSAL,
  voice_spend_unresolved: { status: 409, message: null },
};

/** Refused before any source was asked: who pays could not be told. `unresolved` is the caller's own sentence for that. */
export const unplacedVoiceRefusal = (reason: UnplacedReason, unresolved: string): { status: number; message: string } => ({
  status: UNPLACED[reason].status,
  message: UNPLACED[reason].message ?? unresolved,
});

const SOURCE_NAME: Record<SpendSourceKind, string> = {
  drive_wallet: 'the drive wallet',
  seat_allowance: 'your seat allowance',
  own_credits: 'your own credit balance',
};

/** The source that refused, by name, and why. */
export function voiceSourceRefusalMessage(refusal: SpendRefusal, now: Date = new Date()): string {
  const { title } = spendRefusalCopy({
    reason: refusal.reason,
    source: refusal.source && { source: refusal.source, label: SOURCE_NAME[refusal.source], orgName: null },
    hasOptions: false,
    now,
  });
  return `${title.charAt(0).toUpperCase()}${title.slice(1)}. Nothing was charged.${refusal.options.length > 0 ? ' Choose another source to continue.' : ''}`;
}
