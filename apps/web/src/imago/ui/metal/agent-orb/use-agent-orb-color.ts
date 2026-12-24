'use client';

import { useEffect, useRef } from 'react';
import useSWR, { useSWRConfig } from 'swr';
import { orbColorOf, type AgentOrbColor } from '@pagespace/lib/agents/orb-color';
import { useApiClient } from '@/imago/api/swr-provider';
import { useSocketEvent } from '@/imago/realtime/realtime-provider';
import { useImagoAgents } from '../../chat/use-chat-data/use-chat-data';
import { imagoPageIdOf } from '../../chat/chat-agents/chat-agents';

export const ORB_COLORS_PATH = '/api/ai/page-agents/orb-colors';
export const ORB_COLORS_KEY = ['imago:orb-colors'] as const;

/** Imago's own metal, which carries no colour. */
export type OrbColor = AgentOrbColor | 'silver';

export type ChosenColors = Readonly<Record<string, unknown>>;

export const chosenOrbColors = (body: unknown): ChosenColors => {
  const colors = typeof body === 'object' && body !== null ? (body as { readonly colors?: unknown }).colors : null;
  return typeof colors === 'object' && colors !== null ? (colors as ChosenColors) : {};
};

/**
 * The colours chosen for the agents the viewer can see, by page id. One read serves every orb: an
 * orb that mounts later uses it as it is, and AgentOrbColorSync asks again when pages change.
 */
export const useChosenColors = () => {
  const client = useApiClient();
  const { data, error } = useSWR(
    ORB_COLORS_KEY,
    async () => chosenOrbColors(await client.apiFetch<unknown>(ORB_COLORS_PATH)),
    { revalidateIfStale: false },
  );
  return { chosen: data, failed: data === undefined && error !== undefined };
};

/**
 * The colour of an agent's orb: silver for Imago's own page, else the colour chosen for the agent
 * or its automatic one. Undefined until it is known, so an orb never flashes the wrong colour; if
 * the colours cannot be read, every agent keeps its automatic one. A trashed agent is not among
 * the colours read, so a surface that has its page passes the page's own `stored` value.
 */
export const useAgentOrbColor = (agentId: string, stored?: string | null): OrbColor | undefined => {
  const { agents, error } = useImagoAgents();
  const { chosen, failed } = useChosenColors();
  if (imagoPageIdOf(agents) === agentId) return 'silver';
  if (agents === undefined && error === undefined) return undefined;
  if (stored !== undefined) return orbColorOf(agentId, stored);
  return chosen === undefined && !failed ? undefined : orbColorOf(agentId, chosen?.[agentId]);
};

/** How long a burst of page changes settles before the colours are read again. */
const REFRESH_DELAY_MS = 500;

/** Mounted once by the shell: a colour someone else picks, or one a copied or restored agent brings, reaches every orb on screen. */
export function AgentOrbColorSync(): null {
  const { mutate } = useSWRConfig();
  const pending = useRef<ReturnType<typeof setTimeout> | null>(null);
  const refresh = (): void => {
    if (pending.current !== null) return;
    pending.current = setTimeout(() => {
      pending.current = null;
      void mutate(ORB_COLORS_KEY);
    }, REFRESH_DELAY_MS);
  };
  useSocketEvent('page:updated', refresh);
  useSocketEvent('page:created', refresh);
  useSocketEvent('page:restored', refresh);
  useEffect(() => () => {
    if (pending.current !== null) clearTimeout(pending.current);
    pending.current = null;
  }, []);
  return null;
}
