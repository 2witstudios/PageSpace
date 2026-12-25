'use client';

import { useEffect, useState } from 'react';
import useSWR from 'swr';
import { spendChipModel } from '@pagespace/lib/billing/spend-surface';
import { useConversationSpend, useDriveSpend } from '@/hooks/useConversationSpend';
import { SpendSourcePopover } from '@/components/wallets/SpendSourcePopover';
import { useSpendContextStore, type SpendContext } from '@/stores/useSpendContextStore';
import { useRetainedChatSelection } from '@/imago/retained-adapters/session-selection';
import { RetainedSurface } from '@/imago/retained-adapters/retained-provider';

/**
 * Who pays, in Imago's head, only when there are several sources (spendChipModel): the choice,
 * or a refusal with another source to choose. A single-source refusal shows in the composer's
 * spend strip instead. The focused session is authoritative; a native draft previews its agent's
 * actual drive.
 */
export function HeaderSpendSource({ agentId, conversationId }: { agentId: string | null; conversationId: string | null }) {
  const active = useSpendContextStore(state => state.active);
  const entries = useSpendContextStore(state => state.entries);
  const selection = useRetainedChatSelection(state => state.selection);
  const { data: agent } = useSWR<{ driveId: string }>(!active && !selection && agentId ? `/api/pages/${encodeURIComponent(agentId)}` : null);
  const fallback = selection ? { conversationId: selection.conversationId, driveId: selection.driveId, isGlobal: selection.agentId === null } : agent ? { conversationId, driveId: agent.driveId, isGlobal: false } : null;
  const [pinned, setPinned] = useState<SpendContext | null>(null);
  const [open, setOpen] = useState(false);
  const settled = active?.isResolving ? null : active ?? fallback;
  const target = pinned ?? settled;
  const { spend: conversation, isMissingDraft, previewDriveId, canChoose, choose } = useConversationSpend(target?.conversationId ?? null, { driveId: target?.driveId ?? null, isGlobal: target?.isGlobal ?? false });
  const preview = !target?.conversationId || (isMissingDraft && !conversation);
  const { spend: drive } = useDriveSpend(preview ? previewDriveId ?? target?.driveId ?? null : null);
  const spend = preview ? drive : conversation;
  const resolved = spend?.resolved;
  const selected = resolved?.kind === 'spend' ? spend?.options.find(option => option.walletId === resolved.walletId) ?? null : null;
  // Only several sources earn the head a chip; one source says nothing here, healthy or refused
  // (the strip shows a refusal, and the balance lives in the account menu).
  const chip = spend ? spendChipModel({ ...spend, canChoose: preview || canChoose }) : null;
  const pinnedStillMounted = pinned === null || entries.some(entry => entry.conversationId === pinned.conversationId) || fallback?.conversationId === pinned.conversationId;
  useEffect(() => { if (!pinnedStillMounted) { setOpen(false); setPinned(null); } }, [pinnedStillMounted]);
  if (!spend || !chip) return null;
  return <RetainedSurface fill={false}><SpendSourcePopover chip={chip} options={spend.options} selectedWalletId={selected?.walletId ?? null} driveName={spend.options.find(option => option.driveName)?.driveName ?? null} open={open} onOpenChange={next => { setOpen(next); setPinned(next && target?.conversationId ? target as SpendContext : null); }} onChoose={!preview && canChoose && target?.conversationId ? choose : undefined} isShared={!preview && !canChoose} /></RetainedSurface>;
}
