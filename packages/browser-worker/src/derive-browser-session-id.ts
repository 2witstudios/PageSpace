/**
 * The id of the one browser session a (tenant, owner, agent, conversation,
 * acting person) gets — pure and deterministic, so any web instance finds the
 * same session (and, on Sprites, the same Sprite name) without shared state.
 * The fields are hashed as a JSON array, so no concatenation of two fields can
 * collide with another pair. A different agent, owner, conversation or acting
 * person is a different browser: principals never share a profile. The acting
 * person is in it because a browser can be SIGNED IN (website logins, slice 4):
 * in a shared conversation, the site account one person approved must never be
 * driven by another person's turn.
 */
import { createHash } from 'node:crypto';

export type BrowserSessionCoordinates = {
  readonly tenantId: string;
  readonly ownerId: string;
  readonly agentId: string;
  readonly conversationId: string;
  /** The person whose turn drives the agent (not the session owner). */
  readonly actingUserId: string;
};

const ID_HEX_LENGTH = 40;

export const deriveBrowserSessionId = ({ tenantId, ownerId, agentId, conversationId, actingUserId }: BrowserSessionCoordinates): string =>
  `bws_${createHash('sha256')
    .update(JSON.stringify(['browser-session:v2', tenantId, ownerId, agentId, conversationId, actingUserId]))
    .digest('hex')
    .slice(0, ID_HEX_LENGTH)}`;

export type BrowserMachineCoordinates = Omit<BrowserSessionCoordinates, 'conversationId' | 'actingUserId'>;

/**
 * The id of the machine(s) a (tenant, owner, agent) runs its browser
 * sessions on. A substrate that keeps machines between sessions (Sprites)
 * keys them by this, so an agent's sessions reuse its own installed browser
 * and never another principal's: a different agent or owner is a different
 * machine. The conversation is deliberately absent — sessions of one agent
 * share the machine, never a profile.
 */
export const deriveBrowserMachineId = ({ tenantId, ownerId, agentId }: BrowserMachineCoordinates): string =>
  `bwm_${createHash('sha256')
    .update(JSON.stringify(['browser-machine:v1', tenantId, ownerId, agentId]))
    .digest('hex')
    .slice(0, ID_HEX_LENGTH)}`;
