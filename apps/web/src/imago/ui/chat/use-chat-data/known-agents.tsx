'use client';

import type { ReactNode } from 'react';
import { SWRConfig, unstable_serialize } from 'swr';
import type { BuiltinAgentPointer } from '../chat-model/chat';
import { BUILTIN_AGENTS_KEY } from './builtin-agents-key';

export type KnownAgentsProps = {
  /**
   * The viewer's Imago agents as the server read them, so the chat asks for its conversations and
   * messages at once; SWR revalidates them. Null when the client has to ask first.
   */
  readonly agents: readonly BuiltinAgentPointer[] | null;
  readonly children: ReactNode;
};

/** Whom the chat is with, known from the first render. */
export function KnownAgents({ agents, children }: KnownAgentsProps) {
  return (
    <SWRConfig value={{ fallback: agents === null ? {} : { [unstable_serialize(BUILTIN_AGENTS_KEY)]: agents } }}>
      {children}
    </SWRConfig>
  );
}
