import useSWR from 'swr';
import { isOnPrem } from '@/imago/retained/lib/deployment-mode';

/** The signed-in account, with its accountType. */
export const SESSION_ACCOUNT = '/api/auth/me';

/** The list apps/web answers 404 for where agents cannot hold accounts. */
export const OWNED_AGENTS = '/api/account/agents';

const isPerson = (me: unknown): boolean =>
  typeof me === 'object' && me !== null && 'accountType' in me && me.accountType !== 'agent';

/**
 * Whether the viewer can claim AI agents. Only a person can own one (ADR 0008), and an on-prem
 * server allows it only with the runtime AGENT_SIGNUP_ENABLED, which the browser cannot read:
 * there the agents list itself is asked. Cloud and tenants always allow it. False until known.
 */
export function useCanClaimAgents(): boolean {
  const { data: me } = useSWR<unknown>(SESSION_ACCOUNT);
  const person = isPerson(me);
  const { data: agents } = useSWR<unknown>(person && isOnPrem() ? OWNED_AGENTS : null);
  return person && (!isOnPrem() || agents !== undefined);
}
