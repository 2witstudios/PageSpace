/**
 * Repository for page agent database operations.
 * This seam isolates query-builder details from route handlers,
 * enabling proper unit testing of routes without ORM chain mocking.
 */

import { agentSkillSettings } from '@pagespace/lib/commands/skill-access';
import { db } from '@pagespace/db/db'
import { eq, and, desc, isNull } from '@pagespace/db/operators'
import { pages, drives } from '@pagespace/db/schema/core';
import { applyPageMutation, type PageMutationContext } from '@/services/api/page-mutation-service';

/**
 * Calculate the next position for a page based on sibling positions.
 * Pure function extracted for unit testability.
 */
export function calculateNextPosition(siblingPages: { position: number }[]): number {
  return siblingPages.length > 0 ? siblingPages[0].position + 1 : 1;
}

export interface Drive {
  id: string;
  ownerId: string;
}

export interface ParentPage {
  id: string;
}

export interface AgentData {
  title: string;
  type: 'AI_CHAT';
  content: string;
  position: number;
  driveId: string;
  parentId: string | null;
  isTrashed: boolean;
  systemPrompt?: string | null;
  enabledTools?: string[] | null;
  /**
   * The per-agent sandbox switch, settable at BIRTH. An agent created with
   * sandbox tools in `enabledTools` and no way to say the switch is on was born
   * in the contradiction issue #2460 is about.
   */
  sandboxEnabled?: boolean;
  /** skill-access, settable at birth: null/absent = every skill its tools support. */
  enabledSkills?: string[] | null;
  pinnedSkills?: string[];
  aiProvider?: string | null;
  aiModel?: string | null;
  createdBy?: string | null;
}

export interface CreatedAgent {
  id: string;
  title: string;
  type: string;
}

export const pageAgentRepository = {
  /**
   * Get a drive by ID
   */
  async getDriveById(driveId: string): Promise<Drive | null> {
    const [drive] = await db
      .select({ id: drives.id, ownerId: drives.ownerId })
      .from(drives)
      .where(eq(drives.id, driveId));

    return drive || null;
  },

  /**
   * Get a parent page by ID, verifying it belongs to the specified drive
   */
  async getParentPage(parentId: string, driveId: string): Promise<ParentPage | null> {
    const [parentPage] = await db
      .select({ id: pages.id })
      .from(pages)
      .where(and(
        eq(pages.id, parentId),
        eq(pages.driveId, driveId),
        eq(pages.isTrashed, false)
      ));

    return parentPage || null;
  },

  /**
   * Calculate the next position for a new page in a drive/parent
   */
  async getNextPosition(driveId: string, parentId: string | null): Promise<number> {
    const siblingPages = await db
      .select({ position: pages.position })
      .from(pages)
      .where(and(
        eq(pages.driveId, driveId),
        parentId ? eq(pages.parentId, parentId) : isNull(pages.parentId),
        eq(pages.isTrashed, false)
      ))
      .orderBy(desc(pages.position));

    return calculateNextPosition(siblingPages);
  },

  /**
   * Create a new agent page
   */
  async createAgent(data: AgentData): Promise<CreatedAgent> {
    const [newAgent] = await db
      .insert(pages)
      .values(data)
      .returning({ id: pages.id, title: pages.title, type: pages.type });

    return newAgent;
  },

  /**
   * Get an agent by ID with full details
   */
  async getAgentById(agentId: string): Promise<AgentDetails | null> {
    const [agent] = await db
      .select()
      .from(pages)
      .where(eq(pages.id, agentId));

    if (!agent) return null;

    // Cast enabledTools from unknown (jsonb) to its typed shape
    return {
      id: agent.id,
      title: agent.title,
      type: agent.type,
      driveId: agent.driveId,
      parentId: agent.parentId,
      systemPrompt: agent.systemPrompt,
      enabledTools: agent.enabledTools as string[] | null,
      aiProvider: agent.aiProvider,
      aiModel: agent.aiModel,
      toolExposureMode: agent.toolExposureMode,
      // Coerced rather than passed through: the column is NOT NULL with a
      // default, but this shape is what decides whether the sandbox family is
      // offered, and `undefined` reaching a Boolean gate is the kind of
      // "falsy so it looked fine" that made issue #2460 invisible for a week.
      sandboxEnabled: Boolean(agent.sandboxEnabled),
      defaultEnvId: agent.defaultEnvId,
      isTrashed: agent.isTrashed,
      ...agentSkillSettings(agent),
    } as AgentDetails;
  },

  /**
   * Update an agent's configuration
   * @throws Error if agent not found (no rows updated)
   */
  async updateAgentConfig(
    agentId: string,
    data: AgentConfigUpdate,
    options: { context: PageMutationContext; expectedRevision?: number }
  ): Promise<UpdatedAgent> {
    const updates = Object.fromEntries(
      Object.entries(data).filter(([, value]) => value !== undefined)
    );
    const updatedFields = Object.keys(updates);
    if (updatedFields.length === 0) {
      throw new Error('No agent config fields provided');
    }

    await applyPageMutation({
      pageId: agentId,
      operation: 'agent_config_update',
      updates,
      updatedFields,
      expectedRevision: options.expectedRevision,
      context: {
        ...options.context,
        resourceType: options.context.resourceType ?? 'agent',
      },
    });

    const [updated] = await db
      .select({
        id: pages.id,
        title: pages.title,
        type: pages.type,
        driveId: pages.driveId,
      })
      .from(pages)
      .where(eq(pages.id, agentId))
      .limit(1);

    if (!updated) {
      throw new Error(`Agent not found: ${agentId}`);
    }

    return updated;
  },
};

export interface AgentDetails {
  id: string;
  title: string;
  type: string;
  driveId: string;
  parentId: string | null;
  systemPrompt: string | null;
  enabledTools: string[] | null;
  aiProvider: string | null;
  aiModel: string | null;
  toolExposureMode: 'upfront' | 'search' | null;
  sandboxEnabled: boolean;
  defaultEnvId: string | null;
  isTrashed: boolean;
  /** null = every skill the agent's tools support (skill-access). */
  enabledSkills: string[] | null;
  pinnedSkills: string[];
}

export interface AgentConfigUpdate {
  /** skill-access: null = every skill the agent's tools support. */
  enabledSkills?: string[] | null;
  pinnedSkills?: string[];
  systemPrompt?: string | null;
  enabledTools?: string[] | null;
  aiProvider?: string | null;
  aiModel?: string | null;
  agentDefinition?: string | null;
  visibleToGlobalAssistant?: boolean;
  includeDrivePrompt?: boolean;
  includePageTree?: boolean;
  pageTreeScope?: 'children' | 'drive';
  toolExposureMode?: 'upfront' | 'search';
  /**
   * The per-agent sandbox switch. Writable here for the same reason it is
   * writable from `update_agent_config` (issue #2460): a door that can store a
   * sandbox tool allowlist but not the switch that grants it can only produce
   * configs that mean nothing.
   */
  sandboxEnabled?: boolean;
  /**
   * The drive Environment pre-selected when spawning a new session for this
   * agent — see `pages.defaultEnvId`'s own column comment. `null` clears a
   * previously assigned default; the caller (the route) is responsible for
   * proving the env exists and belongs to the agent's own drive before this
   * ever reaches the update.
   */
  defaultEnvId?: string | null;
}

export interface UpdatedAgent {
  id: string;
  title: string;
  type: string;
  driveId: string;
}
