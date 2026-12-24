import { filterToolsForPresentation, type PresentationHost } from '../core/presentation-policy';
/**
 * THE ASSISTANT SURFACE — what the Global Assistant's turn is given, as ONE
 * piece of code both of its hosts run.
 *
 * Imago replaces the Global Assistant one for one (owner decision 2026-10-06,
 * IMG-10.10). Imago is an AI_CHAT page and runs on `runPageChatTurn`, while the
 * Global Assistant runs on `runGlobalChatTurn` — so "Imago gets what the
 * Global Assistant gets" holds only if neither turn assembles that surface
 * itself. Both call this module instead:
 *
 *  - `selectAssistantTools`: the full `pageSpaceTools` registry through the
 *    Global Assistant's filters (sandbox tier, agent-account tools, read-only,
 *    the web_search toggle, the admin image-generation gate), split into the
 *    core tools sent up front and the rest behind `tool_search` /
 *    `execute_tool`, with the user's command catalog joined to the search
 *    corpus.
 *  - `buildAssistantContext`: the stable and turn-volatile context — the
 *    current location with the Home-drive hint, the drive prompt, the drive
 *    tree (or the all-drives summary), personalization and timezone, and the
 *    agents the user can consult.
 *
 * Integrations come from the one shared resolver
 * (`resolveAssistantIntegrationTools`); desktop MCP tools, `finish` and
 * `ask_user` are merged by each turn on the same rules.
 *
 * Both hosts pass the same saved drive exclusions for their account.
 */
import { hasUsableLoginAccount } from '@/lib/agent-accounts/login-account-availability';
import type { ToolSet } from 'ai';
import { pageSpaceTools } from '@/lib/ai/core/ai-tools';
import {
  filterToolsForAgentAccounts,
  filterToolsForLoginAccounts,
  filterToolsForImageGen,
  filterToolsForMcpScope,
  filterToolsForReadOnly,
  filterToolsForSandboxTier,
  filterToolsForWebSearch,
  type SandboxToolEligibility,
} from '@/lib/ai/core/tool-filtering';
import { shouldExposeImageGen } from '@/lib/ai/core/image-gen-access';
import { splitToolsForExposure, excludeAlwaysUpfront, ALWAYS_UPFRONT_TOOLS } from '@/lib/ai/tools/tool-exposure';
import { createExecuteTool } from '@/lib/ai/tools/execute-tool';
import { createToolSearchTool } from '@/lib/ai/tools/tool-search-tool';
import { addCallableToolsForTurn } from '@/lib/ai/core/callable-tool-surface';
import { listEligibleSkills } from '@/lib/ai/core/skill-catalog';
import { loadUserCommandCatalog, type UserCommandCatalog } from '@/lib/commands/command-catalog-loader';
import { buildLocationTurnPrompt, type LocationAgentAccess } from '@/lib/ai/core/location-prompt';
import { resolveHomeDriveHint } from '@/lib/ai/core/home-drive-hint';
import { buildTimestampSystemPrompt } from '@/lib/ai/core/timestamp-utils';
import { buildAgentAwarenessPrompt } from '@/lib/ai/core/agent-awareness';
import { getPageTreeContext, getDriveListSummary } from '@/lib/ai/core/page-tree-context';
import { getUserPersonalization, getUserTimezone } from '@/lib/ai/core/personalization-utils';
import type { LocationContext } from '@/lib/ai/shared/chat-types';
import type { TurnTimer } from '@/lib/ai/core/turn-timing';
import type { AccessActor } from '@pagespace/lib/permissions/access-actor';
import { getUserDriveAccess } from '@pagespace/lib/permissions/permissions';
import { drivePolicyOrgId } from '@pagespace/lib/permissions/actor-authentication';
import { db } from '@pagespace/db/db';
import { eq } from '@pagespace/db/operators';
import { drives } from '@pagespace/db/schema/core';
import { loggers } from '@pagespace/lib/logging/logger-config';

const NO_EXCLUSIONS: ReadonlySet<string> = new Set();

export interface AssistantToolSelectionInput {
  /** Who is asking: their credential decides org access (D-OW-45). */
  actor: AccessActor;
  readOnly: boolean;
  webSearch: boolean;
  imageGen: boolean;
  isAdmin: boolean;
  /** The payer's sandbox eligibility for this conversation (`resolveSandboxToolEligibilityForConversation`). */
  sandboxTierEligible: SandboxToolEligibility;
  /**
   * Whether the caller is confined to a drive set (`isDriveScopedPrincipal` —
   * a drive-scoped MCP token, or a dispatched worker carrying its ceiling).
   * Account-level-only tools (create_drive) are stripped BEFORE the split, so
   * every advertised surface — the core tools, tool_search's corpus,
   * execute_tool's dispatch map and the non-core catalog — agrees with the
   * listing invariant the non-Imago page branch upholds with the same filter.
   */
  driveScoped: boolean;
  /** The page host supplies this only for the owner's built-in Imago. */
  imagoPageId?: string;
  allowedDriveIds?: readonly string[];
  /** The drive whose commands join the catalog: the drive in view, or null. */
  commandDriveId: string | null;
  /**
   * BYOK (ADR 0009 I6): whose key the turn runs on. On the person's own key an org's drive is
   * out of reach for saved tools, exactly as `buildAssistantContext` keeps it out of the context.
   */
  modelKeySource?: 'managed' | 'user_key';
  presentationHost?: PresentationHost;
  timer?: TurnTimer;
}

export interface AssistantToolSelection {
  /**
   * Every allowed tool by name — the `execute_tool` dispatch map and
   * `tool_search` catalog, and the set integration suppression must read (the
   * final set never carries non-core tool names as top-level keys).
   */
  allTools: ToolSet;
  /** What the model is handed: the core tools plus `tool_search` and `execute_tool`. */
  tools: ToolSet;
  /** The names behind `execute_tool`, for the catalog prompt. */
  nonCoreToolNames: string[];
  userCommandCatalog: UserCommandCatalog;
}

/**
 * The drive whose saved tools a Global Assistant / Imago turn may load: none outside a scoped
 * token's drives. On the person's own
 * key an org's drive contributes nothing (its tools' descriptions and schemas would reach a
 * model the org did not approve); personal tools and non-org drives are unaffected.
 */
async function savedToolDriveFor(
  driveId: string | null,
  modelKeySource: 'managed' | 'user_key' | undefined,
  allowedDriveIds: readonly string[] | undefined,
): Promise<string | null> {
  if (driveId === null) return null;
  // A scoped token's drive ceiling (empty = unscoped): a drive outside it contributes no tools.
  if (allowedDriveIds && allowedDriveIds.length > 0 && !allowedDriveIds.includes(driveId)) return null;
  if (modelKeySource !== 'user_key') return driveId;
  return (await drivePolicyOrgId(driveId)) === null ? driveId : null;
}

type AssistantRegistryInput = Pick<AssistantToolSelectionInput,
  'actor' | 'readOnly' | 'webSearch' | 'imageGen' | 'isAdmin' | 'sandboxTierEligible' | 'driveScoped' | 'imagoPageId' | 'allowedDriveIds' | 'presentationHost'>;

/** PageSpace's own tools for the Global Assistant or the owner's Imago, before anyone's saved tools join them: for a turn and a call. */
export async function filterAssistantTools(input: AssistantRegistryInput): Promise<ToolSet> {
  // The COMPUTE tools (bash/files, git+gh, PTY shells — not the free
  // chat-session family) are stripped for a tier-ineligible payer BEFORE
  // anything reads this set — including integration resolution, whose
  // sandbox-git-overlap suppression keys on these tool NAMES.
  const filtered = filterToolsForImageGen(
    filterToolsForWebSearch(
      filterToolsForReadOnly(
        filterToolsForAgentAccounts(
          filterToolsForSandboxTier(
            filterToolsForMcpScope(filterToolsForPresentation(pageSpaceTools, input.presentationHost), input.driveScoped),
            input.sandboxTierEligible,
          ),
        ),
        input.readOnly,
      ),
      input.webSearch,
    ),
    shouldExposeImageGen({ imageGenEnabled: input.imageGen, isAdmin: input.isAdmin, hasToolDef: true }),
  ) as ToolSet;
  return 'browser_login' in filtered ? (filterToolsForLoginAccounts(filtered, await hasUsableLoginAccount({
    actor: input.actor,
    owner: input.imagoPageId ? { kind: 'imago', agentPageId: input.imagoPageId } : { kind: 'user' },
    ...(input.allowedDriveIds && { allowedDriveIds: input.allowedDriveIds }),
  })) as ToolSet) : filtered;
}

/** The Global Assistant's tools for a caller and their toggles. */
export async function selectAssistantTools(input: AssistantToolSelectionInput): Promise<AssistantToolSelection> {
  // The user's saved callable tools (tool__<name>) and those of the drive in
  // view, only where bash can already run: they execute through these same
  // writeFile/bash tools, so every gate above still decides.
  const allTools = await addCallableToolsForTurn({
    tools: await filterAssistantTools(input),
    allowlist: null,
    actor: input.actor,
    driveId: await savedToolDriveFor(input.commandDriveId, input.modelKeySource, input.allowedDriveIds),
  });
  input.timer?.mark('callable_tools_loaded');

  // Core tools (plus the always-upfront runtime toggles) go to the model with
  // full schemas; everything else is reachable only via execute_tool.
  const { coreTools, nonCoreTools } = splitToolsForExposure(allTools, ALWAYS_UPFRONT_TOOLS);

  // Built-in skills and the per-viewer command list feed tool_search's corpus,
  // so discovery has one search surface.
  const toolNames = Object.keys(allTools);
  const userCommandCatalog = await loadUserCommandCatalog(input.actor, input.commandDriveId, toolNames);
  input.timer?.mark('commands_loaded');

  const directTools: ToolSet = {
    ...coreTools,
    tool_search: createToolSearchTool(
      excludeAlwaysUpfront(allTools, ALWAYS_UPFRONT_TOOLS),
      [...listEligibleSkills(toolNames), ...userCommandCatalog.searchEntries],
    ),
  };
  const tools: ToolSet = {
    ...directTools,
    execute_tool: createExecuteTool(nonCoreTools, { directTools }),
  };

  return { allTools, tools, nonCoreToolNames: Object.keys(nonCoreTools), userCommandCatalog };
}

export interface AssistantContextInput {
  /** Who is asking: their credential decides org access (D-OW-45). */
  actor: AccessActor;
  location: LocationContext | null;
  readOnly: boolean;
  /** Whether the drive tree / all-drives summary is included. */
  showPageTree: boolean;
  /** The caller's token drive ceiling (empty = unscoped), for every derived context read. */
  allowedDriveIds: readonly string[];
  /** The drives the user excludes from both assistants. */
  excludedDriveIds?: ReadonlySet<string>;
  /**
   * BYOK (ADR 0009 I6): whose key the turn runs on. On the person's own OpenRouter key no org's content enters the
   * context: no org drive in view, summary or agent list, and no memory distilled from an org's conversations.
   */
  modelKeySource?: 'managed' | 'user_key';
  timer?: TurnTimer;
}

export interface AssistantContext {
  personalization: Awaited<ReturnType<typeof getUserPersonalization>>;
  /** The user's timezone, for the tool context. */
  timezone: Awaited<ReturnType<typeof getUserTimezone>>;
  /** Turn-volatile: rides the last user message, never the system prompt. */
  timestampPrompt: string;
  /** Turn-volatile, as above. */
  locationPrompt: string;
  drivePromptSection: string;
  agentAwarenessPrompt: string;
  pageTreePrompt: string;
}

/** The Global Assistant's context for a caller at a location. */
export async function buildAssistantContext(input: AssistantContextInput): Promise<AssistantContext> {
  const { actor, readOnly, showPageTree, allowedDriveIds, timer } = input;
  // Legacy location hints have not passed resolveRequestContext. A scoped caller
  // must name an admitted drive before any hint, prompt or tree enters the model.
  const location = allowedDriveIds.length > 0 &&
    (!input.location?.currentDrive || !allowedDriveIds.includes(input.location.currentDrive.id))
    ? null
    : input.location;
  const excludedDriveIds = input.excludedDriveIds ?? NO_EXCLUSIONS;
  const ownKey = input.modelKeySource === 'user_key';

  const [personalization, userTimezone] = await Promise.all([
    getUserPersonalization(actor, { modelKeySource: input.modelKeySource }),
    getUserTimezone(actor.userId),
  ]);
  timer?.mark('personalization');

  // "Current page/drive" is turn-volatile: built as `locationPrompt` and
  // injected via buildVolatileTurnContext, never baked into the system prompt,
  // so that string stays byte-identical across turns wherever the user goes.
  const hasLocation = Boolean(location?.currentPage || location?.currentDrive);
  const homeDriveId = await resolveHomeDriveHint(actor.userId, hasLocation, allowedDriveIds);
  timer?.mark('home_drive_resolved');

  const viewedDriveId = location?.currentDrive?.id ?? null;
  const excludedInView = viewedDriveId !== null && excludedDriveIds.has(viewedDriveId);
  // BYOK (ADR 0009 I6): on the person's own key an org's drive in view is out of reach like an excluded one.
  const orgInViewOnOwnKey = !excludedInView && viewedDriveId !== null && ownKey && (await drivePolicyOrgId(viewedDriveId)) !== null;
  // The drive in view as the assistant may use it: none when it is kept out.
  const driveInView = excludedInView || orgInViewOnOwnKey ? null : viewedDriveId;
  const agentAccess: LocationAgentAccess | undefined = excludedInView
    ? { kind: 'excluded' }
    : orgInViewOnOwnKey ? { kind: 'org_on_own_key' } : undefined;

  const locationPrompt = buildLocationTurnPrompt(location ? {
    currentPage: location.currentPage,
    currentDrive: location.currentDrive,
    breadcrumbs: location.breadcrumbs,
    homeDriveId,
    ...(agentAccess && { agentAccess }),
  } : { homeDriveId });

  let drivePromptSection = '';
  // The drive id comes from the client: its prompt is drive content, so the turn's
  // driver must reach the drive (org sign-in policy included).
  if (driveInView && (await getUserDriveAccess(actor, driveInView))) {
    try {
      const [drive] = await db
        .select({ drivePrompt: drives.drivePrompt })
        .from(drives)
        .where(eq(drives.id, driveInView))
        .limit(1);
      if (drive?.drivePrompt?.trim()) {
        drivePromptSection = `\n\n## DRIVE INSTRUCTIONS\n\nThe following custom instructions have been set for this drive by the drive owner:\n\n${drive.drivePrompt}`;
      }
    } catch (error) {
      loggers.api.error('Assistant context: failed to fetch drive prompt', error as Error);
    }
    timer?.mark('drive_prompt_loaded');
  }

  // `canDelegate` mirrors the session-tool gate: spawn_session is stripped by
  // `filterToolsForReadOnly` as a write tool, and a prompt that names a tool
  // the model does not have makes it attempt delegation that silently fails.
  const agentAwarenessPrompt = await buildAgentAwarenessPrompt(actor, {
    canDelegate: !readOnly,
    allowedDriveIds,
    ...(excludedDriveIds.size > 0 && { excludedDriveIds }),
    ...(ownKey && { withoutOrgDrives: true }),
  });
  timer?.mark('agent_awareness_built');

  let pageTreePrompt = '';
  if (showPageTree) {
    if (driveInView) {
      const treeContext = await getPageTreeContext(actor, { scope: 'drive', driveId: driveInView, allowedDriveIds });
      timer?.mark('page_tree_loaded');
      if (treeContext) {
        pageTreePrompt = `\n\n## WORKSPACE STRUCTURE\n\nHere is the complete workspace structure:\n\n${treeContext}`;
      }
    } else {
      const driveSummary = await getDriveListSummary(actor, { allowedDriveIds, ...(excludedDriveIds.size > 0 && { excludedDriveIds }), ...(ownKey && { withoutOrgDrives: true }) });
      timer?.mark('drive_summary_loaded');
      if (driveSummary) {
        pageTreePrompt = `\n\n## ACCESSIBLE WORKSPACES\n\n${driveSummary}`;
      }
    }
  }

  return {
    personalization,
    timezone: userTimezone,
    timestampPrompt: buildTimestampSystemPrompt(userTimezone),
    locationPrompt,
    drivePromptSection,
    agentAwarenessPrompt,
    pageTreePrompt,
  };
}
