'use client';

import { createContext, useContext } from 'react';

/**
 * The agent page the chat around a component is with, or null outside one. A thread shows its
 * agent's orb while the agent thinks, so the retained chat parts ask this rather than taking a
 * prop through every layer between the chat host and them.
 */
const AgentThreadContext = createContext<string | null>(null);

export const AgentThread = AgentThreadContext.Provider;

export const useThreadAgentId = (): string | null => useContext(AgentThreadContext);
