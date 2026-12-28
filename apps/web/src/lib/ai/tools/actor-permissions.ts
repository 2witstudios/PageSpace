import type { ToolExecutionContext } from '../core/types';
import type { ReadViewablePages } from '@/lib/auth/viewable-pages';
import {
  getUserAccessLevel,
  getUserDriveAccess,
  canUserEditPage,
  canUserDeletePage,
  getBatchPagePermissions,
  getUserAccessiblePagesInDriveWithDetails,
  type PageWithPermissions,
} from '@pagespace/lib/permissions/permissions';
import {
  getAgentAccessLevel,
  getAgentBatchPagePermissions,
  getAgentAccessiblePagesInDrive,
  filterAgentDriveIds,
  hasAgentDriveMembership,
  hasAgentDriveAdminRole,
} from '@pagespace/lib/permissions/agent-permissions';
import {
  getAppAccessLevel,
  getAppBatchPagePermissions,
  getAppDriveMembership,
  getAppDriveAccessLevel,
  getAppAccessiblePagesInDrive,
  hasAppDriveMembership,
} from '@pagespace/lib/permissions/app-permissions';
import { checkDriveAccess } from '@pagespace/lib/services/drive-member-service';
import { checkActorDriveAuthentication, checkActorResourceAuthentication, dropWithheldDerivedPages, filterResourcesForActor } from '@pagespace/lib/permissions/actor-authentication';
import { PageType } from '@pagespace/lib/utils/enums';
import { db } from '@pagespace/db/db';
import { eq, inArray, sql } from '@pagespace/db/operators';
import { pages } from '@pagespace/db/schema/core';
import { userBuiltinAgents } from '@pagespace/db/schema/user-builtin-agents';
import { findOwnImagoHomeDriveId } from '../core/imago-agent-context';
import { imagoChatsClosedTo } from '../core/imago-chat-access';
import { resolveUserAssistantIdentity } from '../core/user-assistant-identity';
import { imagoExcludedDriveIds } from '@pagespace/lib/agents/imago-reach';
import { getDrivePolicies, getPoliciesOfDrives } from '@pagespace/lib/organizations/policy-reader';
import type { OrgPolicies } from '@pagespace/lib/organizations/policies-core';
import { toolModelDecision } from '@pagespace/lib/organizations/org-action-decisions';

/**
 * POL-8 at the tool boundary: content from drive X reaching a model is governed by X's org. A tool running for a chat
 * whose model X's org does not allow may not read X — the global assistant (which runs in no drive) included. Read
 * now, no cache. The model judged is the one the run resolved (toolModelContext); a model run that names no resolved
 * pair is refused, never passed. Only a context that runs no model at all (no pair, not marked) is not judged here.
 */
/** The part of a tool context the POL-8 model check reads. */
export type ModelRunFields = Pick<ToolExecutionContext, 'runsModel' | 'aiProvider' | 'aiModel' | 'modelKeySource'>;

function judgesModel(context: ModelRunFields): boolean {
  return Boolean(context.runsModel || context.aiProvider || context.aiModel || context.modelKeySource);
}

/**
 * BYOK (ADR 0009 I6) at the same boundary: a run on the person's own OpenRouter key reads no org's drive, whatever
 * model it runs — the org's content would otherwise be logged in a personal OpenRouter account outside its control.
 * So a run on their key never adds org content to its conversation, and org content never reaches their key.
 */
function policiesDenyModel(context: ModelRunFields, policies: OrgPolicies | null): boolean {
  if (policies !== null && context.modelKeySource === 'user_key') return true;
  return !toolModelDecision(policies, { provider: context.aiProvider, modelId: context.aiModel }).ok;
}

async function driveDeniedByModelPolicy(context: ModelRunFields, driveId: string): Promise<boolean> {
  if (!judgesModel(context)) return false;
  return policiesDenyModel(context, (await getDrivePolicies(driveId))?.policies ?? null);
}

async function pageDeniedByModelPolicy(context: ModelRunFields, pageId: string): Promise<boolean> {
  if (!judgesModel(context)) return false;
  const [page] = await db.select({ driveId: pages.driveId }).from(pages).where(eq(pages.id, pageId)).limit(1);
  return page ? driveDeniedByModelPolicy(context, page.driveId) : false;
}

/**
 * The same model check for a resource whose content lives in `driveId` but that is reached through another drive (a
 * calendar event shared into a drive the actor can open): the content's own drive decides, not the drive it was
 * reached through.
 */
export async function driveReadableByModel(context: ModelRunFields, driveId: string): Promise<boolean> {
  return !(await driveDeniedByModelPolicy(context, driveId));
}

/**
 * The same call for a list that asks the model rules itself (`drivesForModel`) and says what they left out: every other
 * check applies, and the list does not fail when only those rules cannot be read. Never for reading content.
 * `multi_drive_list_agents` lists the agents of a drive this way, which has just passed `drivesForModel`.
 */
export function withoutModelRules(context: ToolExecutionContext): ToolExecutionContext {
  return { ...context, runsModel: undefined, aiProvider: undefined, aiModel: undefined, modelKeySource: undefined };
}

/** `driveReadableByModel` for many drives, in one read. Throws when the rules cannot be read. */
export async function drivesReadableByModel(context: ModelRunFields, driveIds: readonly string[]): Promise<ReadonlySet<string>> {
  if (driveIds.length === 0 || !judgesModel(context)) return new Set(driveIds);
  const governing = await getPoliciesOfDrives(driveIds);
  return new Set(driveIds.filter((driveId) => !policiesDenyModel(context, governing.get(driveId) ?? null)));
}

/**
 * POL-8 for content injected into a run outside a tool call (a command's pages): the same model check the tools
 * get, without the access check the caller has already made.
 */
export async function pageReadableByModel(context: ModelRunFields, pageId: string): Promise<boolean> {
  return !(await pageDeniedByModelPolicy(context, pageId));
}

// toolActor lives in its own dependency-free module: tool-name catalogs the browser imports (sandbox-tools,
// sandbox-git-tools) need it, and this module pulls the server-only permission layer.
import { toolActor } from './tool-actor';
export { toolActor };

/**
 * SEC-2/3: the org sign-in policy of the page's (or drive's) org, asked of the person (or automation) driving the
 * turn — WHOEVER the tool authorizes as. A page agent's own drive memberships widen what it may reach, never which
 * org's sign-in rule the driver must satisfy, so a stale or weak credential cannot read org content through an
 * agent homed elsewhere.
 */
async function passesSignInPolicy(context: ToolExecutionContext, resourceId: string): Promise<boolean> {
  return (await checkActorResourceAuthentication(toolActor(context), resourceId)).allowed;
}

async function passesDriveSignInPolicy(context: ToolExecutionContext, driveId: string): Promise<boolean> {
  return (await checkActorDriveAuthentication(toolActor(context), driveId)).allowed;
}

export function getAgentPageId(context: ToolExecutionContext): string | undefined {
  return context.chatSource?.type === 'page' ? context.chatSource.agentPageId : undefined;
}

/**
 * Whether a page-agent has opted into user-scoped reach (`pages.userScopedAccess`,
 * owner-toggled via update_agent_config, default false). When true, tools that
 * would otherwise confine the agent to its own drive memberships should fall
 * back to the invoking user's own access instead — for personal/global-style
 * assistants that need the user's full reach rather than explicit membership.
 *
 * Carries the SAME AI_CHAT type gate as resolveActingAgentId — the two seams
 * answer the same question ("is this an agent acting with the user's reach?")
 * and consumers (MachineDirectoryRuntimeDeps.isUserScopedAgent) are documented
 * as mirroring them. The column is AI_CHAT-only by construction today, but a
 * permissions seam does not lean on a schema invariant holding forever: a
 * non-agent row that somehow carries the flag must not widen the machine
 * Settings-toggle exemption.
 */
export async function hasAgentUserScopedAccess(agentPageId: string): Promise<boolean> {
  const row = await fetchActingPageRow(agentPageId);
  return row?.type === PageType.AI_CHAT && row.userScopedAccess;
}

/**
 * The ONE row both actor gates read for `chatSource.agentPageId`: is this page
 * actually an agent (`type`), has it opted into user-scoped reach
 * (`userScopedAccess`), and is it someone's built-in Imago agent
 * (`builtinOwnerId`, from `user_builtin_agents`)? Kept as a single select so
 * the gates below cost zero additional queries on a path every tool call runs
 * through.
 */
async function fetchActingPageRow(agentPageId: string) {
  const [row] = await db
    .select({ type: pages.type, userScopedAccess: pages.userScopedAccess, builtinOwnerId: userBuiltinAgents.userId })
    .from(pages)
    .leftJoin(userBuiltinAgents, eq(userBuiltinAgents.pageId, pages.id))
    .where(eq(pages.id, agentPageId));
  return row;
}

/**
 * Who a tool call acts as — the ONE decision every gate below branches on.
 *
 *  - `user`: the invoking user's own access. No agent, a non-agent page, or a
 *    page agent that opted into user-scoped reach.
 *  - `agent`: a membership-scoped page agent: its own `drive_agent_members`
 *    reach, never the user's.
 *  - `imago`: the invoking user's OWN built-in Imago agent (owner decision
 *    2026-10-06): the Global Assistant's replacement, so it acts with the
 *    user's full reach — every drive, member-only drive, shared and private
 *    page — minus the drives the user keeps it out of (`imago_drive_access`
 *    off). An excluded drive is denied outright: its pages, its drive-level
 *    gates, its listings.
 *  - `nobody`: someone else's Imago agent, however it was reached (consult,
 *    @mention, workflow, ask_agent, a page chat on a shared page). It acts for
 *    its owner alone, so for anyone else it reaches nothing (IMG-4.9's rule,
 *    kept by IMG-10.10) — it does NOT fall through to the invoker's reach the
 *    way an ordinary user-scoped agent does.
 */
type Actor =
  | { kind: 'user' }
  | { kind: 'agent'; agentPageId: string }
  | { kind: 'imago'; excludedDriveIds: ReadonlySet<string> }
  | { kind: 'nobody'; agentPageId: string };

const USER_ACTOR: Actor = { kind: 'user' };

/** For a caller about to start `context.conversationId`: there is no row yet to recognise the person's own Imago by. */
interface ActorOptions { startsChat?: boolean }

async function resolveActor(context: ToolExecutionContext, { startsChat = false }: ActorOptions = {}): Promise<Actor> {
  const agentPageId = getAgentPageId(context);
  if (!agentPageId) return USER_ACTOR;
  const row = await fetchActingPageRow(agentPageId);
  if (row?.type !== PageType.AI_CHAT) return USER_ACTOR;
  if (row.builtinOwnerId != null) {
    if (row.builtinOwnerId !== context.userId) return { kind: 'nobody', agentPageId };
    const isOwnImago = startsChat
      ? (await findOwnImagoHomeDriveId(context.userId, agentPageId)) !== null
      : (await resolveUserAssistantIdentity(toolActor(context), context.conversationId))?.agentPageId === agentPageId;
    if (!isOwnImago) return { kind: 'nobody', agentPageId };
    return { kind: 'imago', excludedDriveIds: await imagoExcludedDriveIds(context.userId) };
  }
  return row.userScopedAccess ? USER_ACTOR : { kind: 'agent', agentPageId };
}

/** The drive a page id lives in, or the id itself when it names a drive (create_page's root path). */
async function driveIdOf(pageOrDriveId: string): Promise<string> {
  const [row] = await db.select({ driveId: pages.driveId }).from(pages).where(eq(pages.id, pageOrDriveId));
  return row?.driveId ?? pageOrDriveId;
}

/** Whether the actor's user-scoped reach is cut off in `driveId`: excluded for Imago, everywhere for nobody. */
function deniedDrive(actor: Actor, driveId: string): boolean {
  if (actor.kind === 'nobody') return true;
  return actor.kind === 'imago' && actor.excludedDriveIds.has(driveId);
}

/** `deniedDrive` for a page (or a drive id standing in for its root). */
async function deniedPage(actor: Actor, pageId: string): Promise<boolean> {
  if (actor.kind === 'nobody') return true;
  if (actor.kind !== 'imago' || actor.excludedDriveIds.size === 0) return false;
  return actor.excludedDriveIds.has(await driveIdOf(pageId));
}

/**
 * The agent id the canActor* helpers should authorize as, or undefined when
 * the caller is not a page-agent OR the agent has user-scoped access — in
 * both cases the helpers fall through to the invoking user's own access.
 * Invoker-scoped by design: a user-scoped agent acts with the CURRENT
 * chatter's reach, never its owner's.
 *
 * "Not a page-agent" is a claim about the PAGE, not just about whether a
 * chatSource carries an id: a chat on any non-AI_CHAT page carries THAT page
 * as agentPageId (api/ai/chat/route.ts sets it for every page chat), and a
 * non-agent page must not be treated as an acting agent — no driveAgentMembers
 * row can ever exist for it, so every getAgentAccessLevel lookup returned null
 * and denied. Falling through to the authenticated user is the honest actor —
 * the chat route already authorized that user against the page. A missing
 * page row is a non-agent for the same reason (and the user's own ACL still
 * denies a page that does not exist).
 *
 * Nested (ask_agent) runs inherit the PARENT's actor identity by design —
 * agent-communication-tools.ts spreads the caller's context, and
 * sandbox-tools-runtime's activeMachineAgentPageId documents the same "the
 * agent's own page or the parent's for a sub-agent" rule. So a consulted agent
 * reached FROM a machine pane also resolves to the invoking user: bounded by
 * that user's own ACL, never beyond it, and never wider than what the pane's
 * own tools already reach. Before this gate that whole path was dead, not
 * tighter — ask_agent's own canActorViewPage gate denied at the door.
 *
 * The invoker's own Imago agent resolves to undefined too: it acts with the
 * user's reach, so callers take the user branch — and must pass what that
 * branch enumerates through `filterDriveIdsForActor`, which drops the drives
 * the user keeps Imago out of. Someone else's Imago agent resolves to its page
 * id, so callers take the agent branch, where it reaches nothing.
 *
 * Exported for tools that branch on the same "is this a membership-scoped
 * agent, or should it fall through to the user's own reach" question outside
 * these chokepoints (e.g. drive discovery/creation) — reuse this instead of
 * re-deriving `getAgentPageId(context) && !hasAgentUserScopedAccess(...)` inline.
 */
export async function resolveActingAgentId(context: ToolExecutionContext): Promise<string | undefined> {
  const actor = await resolveActor(context);
  // `nobody` answers as an agent so callers take the membership branch, where
  // `filterAgentDriveIdsByActorReach` then gives it no drive at all — never the
  // user branch, which would hand it the invoker's drives.
  return actor.kind === 'agent' || actor.kind === 'nobody' ? actor.agentPageId : undefined;
}

/**
 * Whether the caller carries an MCP drive-scope restriction (a non-empty
 * allowedDriveIds). Empty/undefined means full access — session auth or an
 * unscoped token — and skips all scope checks.
 *
 * Exported as `isMcpScoped` for tools that should be blocked entirely for
 * drive-scoped tokens (e.g. creating a brand-new drive), mirroring the
 * /api/mcp/drives REST gate.
 */
export function isMcpScoped(context: ToolExecutionContext): boolean {
  return (context.mcpAllowedDriveIds?.length ?? 0) > 0;
}

/** The drives a scheduled or triggered run is confined to, or null for a run that is not confined. */
export function confinedRunDrives(context: ToolExecutionContext | undefined): readonly string[] | null {
  const actor = context?.accessActor;
  return actor?.via === 'automation' && actor.scope.kind === 'drives' ? actor.scope.driveIds : null;
}

/**
 * The drives a run is limited to, or null for one with the whole account. The limit comes from a drive-scoped token or
 * from a scheduled or triggered run's own drives, and from both when a run has both. An empty list means no drive at
 * all, never "no limit".
 *
 * This is about REACH. `isMcpScoped` stays the question about a token and its role.
 */
export function runDriveLimit(context: ToolExecutionContext | undefined): readonly string[] | null {
  const token = context !== undefined && isMcpScoped(context) ? context.mcpAllowedDriveIds ?? [] : null;
  const run = confinedRunDrives(context);
  if (run === null) return token;
  return token === null ? run : run.filter((driveId) => token.includes(driveId));
}

/** Whether the run is limited to some drives, by its token or by being a scheduled or triggered run (`runDriveLimit`). */
export function isRunLimitedToDrives(context: ToolExecutionContext | undefined): boolean {
  return runDriveLimit(context) !== null;
}

/** Whether this is a scheduled or triggered run confined to its drives. */
export function isConfinedRun(context: ToolExecutionContext | undefined): boolean {
  return confinedRunDrives(context) !== null;
}

/**
 * The conversation a confined run is working in. A workflow that runs Imago keeps that one chat, though every other
 * chat of Imago's is closed to it. Null for every other run: a token never opens a chat by standing in it.
 */
export function ownRunConversationId(context: ToolExecutionContext | undefined): string | null {
  return isConfinedRun(context) ? context?.conversationId ?? null : null;
}

/** `ownRunConversationId`, when that conversation is on this agent's page. */
export function ownRunConversationOn(context: ToolExecutionContext | undefined, pageId: string): string | null {
  return context?.chatSource?.agentPageId === pageId ? ownRunConversationId(context) : null;
}

/**
 * Whether the chats of this agent are closed to the run: a built-in Imago page's chats need the whole account
 * (`imago-chat-access.ts`), and so do the Global Assistant's (`null`). With a `conversationId` the question is about
 * that one chat, and a confined run's own is open. Tools answer a closed chat exactly as they answer a page
 * or chat that is not there.
 */
export async function isChatPageClosed(
  context: ToolExecutionContext | undefined,
  pageId: string | null,
  conversationId?: string,
): Promise<boolean> {
  if (conversationId !== undefined && conversationId === ownRunConversationId(context)) return false;
  const limited = isRunLimitedToDrives(context);
  return pageId === null ? limited : imagoChatsClosedTo(limited, pageId);
}

function hasMcpScope(context: ToolExecutionContext): boolean {
  return isMcpScoped(context);
}

/**
 * Whether the app-member RBAC ceiling applies: a drive-scoped MCP token whose
 * own membership role (mcp_token_drives) caps every tool action. Older callers
 * that set only mcpAllowedDriveIds (no token id) keep the scope-only behavior.
 */
function hasAppTokenCeiling(context: ToolExecutionContext): boolean {
  return !!context.mcpTokenId && isMcpScoped(context);
}

/**
 * Whether the token's membership row in this drive carries an EXPLICIT role.
 * Inherit rows (role NULL) apply NO tool-layer ceiling: the key acts as its
 * owner, the route gate already ran the owner's access, and an agent actor
 * keeps its own ACL (pre-RBAC behavior). Explicit roles cap deny-only.
 */
async function hasExplicitAppRole(
  context: ToolExecutionContext,
  driveId: string,
): Promise<boolean> {
  const membership = await getAppDriveMembership(toolActor(context), context.mcpTokenId!, driveId);
  return membership !== null && membership.role !== null;
}

/**
 * Deny-only page-level cap from the token's own drive-membership role. Returns
 * true when the ceiling applies and the token's role does NOT grant the needed
 * permission. Never grants anything the actor's own ACL would deny; a no-op
 * for inherited (role NULL) memberships.
 */
async function pageDeniedByAppToken(
  context: ToolExecutionContext,
  pageId: string,
  need: 'view' | 'edit' | 'delete',
): Promise<boolean> {
  if (!hasAppTokenCeiling(context)) return false;
  const [row] = await db.select({ driveId: pages.driveId }).from(pages).where(eq(pages.id, pageId));
  const driveId = row?.driveId ?? pageId;
  if (!(await hasExplicitAppRole(context, driveId))) return false;
  const level = await getAppAccessLevel(toolActor(context), context.mcpTokenId!, pageId);
  if (!level) return true;
  switch (need) {
    case 'view': return !level.canView;
    case 'edit': return !level.canEdit;
    case 'delete': return !level.canDelete;
  }
}

/**
 * True when a scoped MCP caller is trying to reach a drive outside its token
 * scope. The actor's own ACL (user or agent) is checked separately; this is an
 * additional ceiling that a scoped token can never exceed, mirroring
 * checkMCPDriveScope on the REST surface.
 *
 * Exported so tools that authorize via primitives OTHER than the canActor*
 * chokepoint (e.g. activity, calendar, member listing) can apply the same
 * ceiling without changing their existing permission logic. Deny-only and a
 * no-op for unscoped callers, so it never affects the in-app product.
 */
export function driveOutsideMcpScope(context: ToolExecutionContext, driveId: string): boolean {
  if (!hasMcpScope(context)) return false;
  return !context.mcpAllowedDriveIds!.includes(driveId);
}

/**
 * Filter a list of drive IDs down to those a scoped MCP token may reach.
 * Returns the input unchanged for unscoped callers (full access).
 */
export function filterDriveIdsByMcpScope(
  context: ToolExecutionContext,
  driveIds: string[],
): string[] {
  if (!hasMcpScope(context)) return driveIds;
  const allowed = new Set(context.mcpAllowedDriveIds);
  return driveIds.filter((id) => allowed.has(id));
}

/**
 * Page-level equivalent: resolves the page's drive (only when a scope is active)
 * and checks it against the token scope.
 *
 * The create_page root path authorizes by passing the DRIVE id to
 * canActorEditPage ("the drive is the parent of root pages"), so when no page
 * row matches we fall back to treating the id as a drive id and checking that
 * against the scope. A genuinely unknown id matches neither and stays
 * fail-closed (the actor ACL would reject it anyway).
 */
async function pageOutsideMcpScope(context: ToolExecutionContext, pageId: string): Promise<boolean> {
  if (!hasMcpScope(context)) return false;
  const [row] = await db.select({ driveId: pages.driveId }).from(pages).where(eq(pages.id, pageId));
  const driveId = row?.driveId ?? pageId;
  return !context.mcpAllowedDriveIds!.includes(driveId);
}

/**
 * How many parent hops the own-subtree walk below will follow before giving
 * up. Page trees are shallow in practice; the bound only turns a pathological
 * or cyclic parent chain into a denial instead of a hang.
 */
const AGENT_SUBTREE_WALK_LIMIT = 32;

/**
 * Whether `pageId` is the acting agent's own page or one of its descendants.
 *
 * An agent's own subtree is the one space it is meant to author: the Agent
 * Memory feature (lib/ai/core/agent-memory.ts) instructs every AI_CHAT agent
 * to create and edit an "Agent Memory" child of its own page, but the default
 * drive membership (MEMBER) resolves canEdit:false on every non-channel page,
 * so every write there was refused — create_page against the agent page as
 * parent and every line edit on the memory page alike (cron workflow runs fail
 * this way since the workflow executor began carrying the agent identity into
 * the tool context). Children of the agent page can only come to exist by an
 * actor already passing the edit gate on the agent page, so the subtree
 * carries no authority the agent was not already trusted with.
 *
 * Delete is deliberately NOT granted by this walk — an agent must not be able
 * to trash its own page (or its memory) even though it may write them.
 */
async function isAgentOwnedPage(agentPageId: string, pageId: string): Promise<boolean> {
  let currentId: string | null = pageId;
  for (let hops = 0; currentId && hops < AGENT_SUBTREE_WALK_LIMIT; hops++) {
    if (currentId === agentPageId) return true;
    const [row] = await db
      .select({ parentId: pages.parentId })
      .from(pages)
      .where(eq(pages.id, currentId));
    currentId = row?.parentId ?? null;
  }
  return false;
}

/** isAgentOwnedPage for many pages, in one query: those the walk down from the agent's page finds in as many steps. */
async function agentOwnedAmong(agentPageId: string, pageIds: string[]): Promise<ReadonlySet<string>> {
  const result = await db.execute(sql`
    WITH RECURSIVE owned (id, hops) AS (
      SELECT ${agentPageId}::text, 0
      UNION
      SELECT p.id, owned.hops + 1 FROM pages p JOIN owned ON p."parentId" = owned.id
      WHERE owned.hops + 1 < ${AGENT_SUBTREE_WALK_LIMIT}
    )
    SELECT DISTINCT id FROM owned
  `);
  const owned = new Set((result.rows as Array<{ id: string }>).map((row) => row.id));
  return new Set(pageIds.filter((id) => owned.has(id)));
}

export interface TreePermission { canEdit: boolean; canDelete: boolean }

/**
 * What the actor may do on each page of a tree, the trash included: for every page the answers of canActorEditPage and
 * canActorDeletePage, gate by gate as they ask them, in a number of queries that depends on the drives, not on the
 * pages. A page it leaves out gets neither.
 */
export async function getActorTreePermissions(
  context: ToolExecutionContext,
  pageIds: string[],
): Promise<ReadonlyMap<string, TreePermission>> {
  if (pageIds.length === 0) return new Map();
  const user = toolActor(context);
  const driveOf = new Map(
    (await db.select({ id: pages.id, driveId: pages.driveId }).from(pages).where(inArray(pages.id, pageIds))).map((row) => [row.id, row.driveId]),
  );
  const signedIn = await filterResourcesForActor(user, [...driveOf.keys()]);
  const actor = await resolveActor(context);
  const ids = [...driveOf].flatMap(([id, driveId]) => signedIn.has(id) && !driveOutsideMcpScope(context, driveId) && !deniedDrive(actor, driveId) ? [id] : []);
  const driveIds = [...new Set(ids.map((id) => driveOf.get(id)!))];
  if (ids.length === 0) return new Map();

  const drivesWhere = async (holds: (driveId: string) => Promise<boolean>) =>
    new Set((await Promise.all(driveIds.map(async (id) => ((await holds(id)) ? [id] : [])))).flat());
  const notForModel = await drivesWhere((id) => driveDeniedByModelPolicy(context, id));
  const cappedDrives = hasAppTokenCeiling(context) ? await drivesWhere((id) => hasExplicitAppRole(context, id)) : new Set<string>();
  const caps = cappedDrives.size > 0
    ? await getAppBatchPagePermissions(user, context.mcpTokenId!, [...cappedDrives], ids, { trashedToo: true })
    : new Map<string, TreePermission>();

  const agentPageId = actor.kind === 'agent' ? actor.agentPageId : null;
  const held = agentPageId
    ? await getAgentBatchPagePermissions(agentPageId, ids)
    : await getBatchPagePermissions(user, ids, undefined, { trashedToo: true });
  const owned = agentPageId ? await agentOwnedAmong(agentPageId, ids) : new Set<string>();

  return new Map(ids.map((id) => {
    const driveId = driveOf.get(id)!;
    const capped = cappedDrives.has(driveId);
    const cap = caps.get(id);
    const level = held.get(id);
    return [id, {
      canEdit: !notForModel.has(driveId) && (!capped || cap?.canEdit === true) && (owned.has(id) || level?.canEdit === true),
      canDelete: (!capped || cap?.canDelete === true) && level?.canDelete === true,
    }];
  }));
}

export async function canActorEditPage(
  context: ToolExecutionContext,
  pageId: string,
  options?: ActorOptions,
): Promise<boolean> {
  if (await pageOutsideMcpScope(context, pageId)) return false;
  if (!(await passesSignInPolicy(context, pageId))) return false;
  if (await pageDeniedByModelPolicy(context, pageId)) return false;
  if (await pageDeniedByAppToken(context, pageId, 'edit')) return false;
  const actor = await resolveActor(context, options);
  if (actor.kind === 'agent') {
    return (await isAgentOwnedPage(actor.agentPageId, pageId)) ||
      ((await getAgentAccessLevel(actor.agentPageId, pageId))?.canEdit ?? false);
  }
  if (await deniedPage(actor, pageId)) return false;
  return canUserEditPage(toolActor(context), pageId);
}

export async function canActorDeletePage(
  context: ToolExecutionContext,
  pageId: string,
): Promise<boolean> {
  if (await pageOutsideMcpScope(context, pageId)) return false;
  if (!(await passesSignInPolicy(context, pageId))) return false;
  if (await pageDeniedByAppToken(context, pageId, 'delete')) return false;
  const actor = await resolveActor(context);
  if (actor.kind === 'agent') {
    return (await getAgentAccessLevel(actor.agentPageId, pageId))?.canDelete ?? false;
  }
  if (await deniedPage(actor, pageId)) return false;
  return canUserDeletePage(toolActor(context), pageId);
}

export async function canActorViewPage(
  context: ToolExecutionContext,
  pageId: string,
): Promise<boolean> {
  if (await pageOutsideMcpScope(context, pageId)) return false;
  if (!(await passesSignInPolicy(context, pageId))) return false;
  if (await pageDeniedByModelPolicy(context, pageId)) return false;
  if (await pageDeniedByAppToken(context, pageId, 'view')) return false;
  const actor = await resolveActor(context);
  if (actor.kind === 'agent') {
    return (await getAgentAccessLevel(actor.agentPageId, pageId))?.canView ?? false;
  }
  if (await deniedPage(actor, pageId)) return false;
  const perms = await getUserAccessLevel(toolActor(context), pageId);
  return perms?.canView ?? false;
}

/**
 * Whether the actor may CONSULT (ask) an agent — the one rule shared by the
 * invoke-an-agent engine (executeAskAgent) and the channel-mention responder,
 * so the responder's preliminary gate and the engine's own gate can never
 * disagree.
 *
 * Viewing the agent's page is sufficient. It is not necessary for a GUEST
 * agent: one homed in another drive and added to the drive the actor is
 * operating in (see drive-agent-service) precisely so that drive's members can
 * talk to it, though they may not see its home page. So the second grant is:
 * the agent is a member of `currentDriveId` (falling back to the actor's
 * locationContext drive), lives in a different drive, AND the actor can access
 * `currentDriveId` under its own ceiling (canActorAccessDrive: MCP scope,
 * app-token ceiling, agent membership or user access). Every agent also has a
 * membership row in its home drive; that row is the agent's own reach, not a
 * grant to consult it, so at home the page's view permission decides.
 */
export async function canActorConsultAgent(
  context: ToolExecutionContext,
  agentPageId: string,
  currentDriveId?: string | null,
): Promise<boolean> {
  if (await canActorViewPage(context, agentPageId)) return true;
  const driveId = currentDriveId ?? context.locationContext?.currentDrive?.id ?? null;
  if (!driveId) return false;
  if (!(await hasAgentDriveMembership(agentPageId, driveId))) return false;
  const [agentPage] = await db.select({ driveId: pages.driveId }).from(pages).where(eq(pages.id, agentPageId));
  if (!agentPage || agentPage.driveId === driveId) return false;
  return canActorAccessDrive(context, driveId);
}

export async function canActorAccessDrive(
  context: ToolExecutionContext,
  driveId: string,
): Promise<boolean> {
  if (driveOutsideMcpScope(context, driveId)) return false;
  if (!(await passesDriveSignInPolicy(context, driveId))) return false;
  if (await driveDeniedByModelPolicy(context, driveId)) return false;
  // Membership ceiling only (not drive-level view): callers page-filter their
  // results via getActorAccessiblePagesInDrive / canActorViewPage, so a token
  // with only per-page custom-role grants keeps access to those pages.
  if (hasAppTokenCeiling(context) && !(await hasAppDriveMembership(toolActor(context), context.mcpTokenId!, driveId))) {
    return false;
  }
  const actor = await resolveActor(context);
  if (actor.kind === 'agent') return hasAgentDriveMembership(actor.agentPageId, driveId);
  if (deniedDrive(actor, driveId)) return false;
  return getUserDriveAccess(toolActor(context), driveId);
}

/**
 * Whether the actor may manage drive-level resources that require elevated
 * authority — currently standalone cron workflows. Mirrors the workflows REST
 * API (apps/web/src/app/api/workflows/route.ts), which gates on owner/admin.
 *
 * User actors must be the drive owner or an admin (not merely a member or a
 * page-permission grantee). Agent actors are gated by their drive membership —
 * the same authority model used by every other agent write tool — since which
 * agents may schedule workflows is controlled by the agent's enabledTools
 * allowlist, configured by an owner/admin.
 */
export async function canActorManageDrive(
  context: ToolExecutionContext,
  driveId: string,
): Promise<boolean> {
  return driveGateWithAgentCheck(context, driveId, hasAgentDriveMembership);
}

/**
 * Shared body of the two drive-level gates. The MCP scope ceiling, the
 * app-token ceiling and the user owner/admin fallback are identical for both
 * and MUST stay that way — if one of those ever tightens and only one gate
 * picks it up, the looser gate becomes the way in. Only the agent question
 * differs, so that is the one thing injected.
 */
async function driveGateWithAgentCheck(
  context: ToolExecutionContext,
  driveId: string,
  agentCheck: (agentPageId: string, driveId: string) => Promise<boolean>,
): Promise<boolean> {
  if (driveOutsideMcpScope(context, driveId)) return false;
  if (!(await passesDriveSignInPolicy(context, driveId))) return false;
  if (await driveDeniedByAppToken(context, driveId, 'manage')) return false;
  const actor = await resolveActor(context);
  if (actor.kind === 'agent') return agentCheck(actor.agentPageId, driveId);
  // Imago manages or administers a drive (cron workflows, cross-drive moves
  // in) exactly where its user may — never in a drive the user keeps it out of.
  if (deniedDrive(actor, driveId)) return false;
  const access = await checkDriveAccess(driveId, toolActor(context));
  return access.isOwner || access.isAdmin;
}

/**
 * Whether the actor may ADMINISTER a drive — the owner/admin bar, enforced
 * uniformly for user and agent actors alike.
 *
 * Deliberately separate from `canActorManageDrive`. That helper resolves an
 * agent actor to `hasAgentDriveMembership`, a bare row-existence check that
 * ignores `role`, which is the right model for tools whose reach is already
 * bounded by the agent's enabledTools allowlist. It is the WRONG model for
 * accepting content into a drive from outside it: a plain MEMBER agent would
 * clear a bar that /api/pages/bulk-move denies to a human without OWNER/ADMIN,
 * and the moved subtree would land in a drive on weaker authority than the REST
 * path requires. Used by the cross-drive move's destination check.
 */
export async function canActorAdministerDrive(
  context: ToolExecutionContext,
  driveId: string,
): Promise<boolean> {
  return driveGateWithAgentCheck(context, driveId, hasAgentDriveAdminRole);
}

/**
 * D-OW-62: an agent's membership listing knows nothing of the credential driving it, so pages restating org-derived
 * content (memory pages) that a contributing org's sign-in policy withholds from that credential are dropped here, as
 * the user listing (getUserAccessiblePagesInDriveWithDetails) drops them.
 */
async function withoutWithheldDerivedPages(
  context: ToolExecutionContext,
  listed: PageWithPermissions[],
): Promise<PageWithPermissions[]> {
  const readable = new Set(await dropWithheldDerivedPages(toolActor(context), listed.map((page) => page.id)));
  return listed.filter((page) => readable.has(page.id));
}

export async function getActorAccessiblePagesInDrive(
  context: ToolExecutionContext,
  driveId: string,
): Promise<PageWithPermissions[]> {
  if (driveOutsideMcpScope(context, driveId)) return [];
  if (!(await passesDriveSignInPolicy(context, driveId))) return [];
  if (await driveDeniedByModelPolicy(context, driveId)) return [];
  const actor = await resolveActor(context);
  if (deniedDrive(actor, driveId)) return [];
  const actorPages = actor.kind === 'agent'
    ? await withoutWithheldDerivedPages(context, await getAgentAccessiblePagesInDrive(actor.agentPageId, driveId))
    : await getUserAccessiblePagesInDriveWithDetails(toolActor(context), driveId);
  if (!hasAppTokenCeiling(context)) return actorPages;
  // Inherit rows apply no ceiling — the key acts as its owner.
  if (!(await hasExplicitAppRole(context, driveId))) return actorPages;

  // App-member ceiling: intersect with the token's own accessible set, AND-ing
  // each permission flag so the token never exceeds its explicit membership role.
  const capById = new Map(
    (await getAppAccessiblePagesInDrive(toolActor(context), context.mcpTokenId!, driveId)).map((p) => [p.id, p.permissions]),
  );
  return actorPages
    .filter((p) => capById.get(p.id)?.canView)
    .map((p) => {
      const cap = capById.get(p.id)!;
      return {
        ...p,
        permissions: {
          canView: p.permissions.canView && cap.canView,
          canEdit: p.permissions.canEdit && cap.canEdit,
          canShare: p.permissions.canShare && cap.canShare,
          canDelete: p.permissions.canDelete && cap.canDelete,
        },
      };
    });
}

/** Which pages the actor can view. Each drive is listed once and kept, so make a new one for each read. */
export const viewableByActor = (context: ToolExecutionContext): ReadViewablePages => {
  const listDrive = async (driveId: string): Promise<ReadonlySet<string>> => {
    // The drive check also refuses a scoped key whose owner left the drive
    const listed = (await canActorAccessDrive(context, driveId)) ? await getActorAccessiblePagesInDrive(context, driveId) : [];
    return new Set(listed.map((page) => page.id));
  };
  const drives = new Map<string, Promise<ReadonlySet<string>>>();

  return async (pageIds) => {
    if (pageIds.length === 0) return new Set();
    const rows = await db.selectDistinct({ driveId: pages.driveId }).from(pages).where(inArray(pages.id, pageIds));
    const listed = await Promise.all(rows.map(({ driveId }) => {
      const drive = drives.get(driveId) ?? listDrive(driveId);
      drives.set(driveId, drive);
      return drive;
    }));
    return new Set(pageIds.filter((id) => listed.some((drive) => drive.has(id))));
  };
};

/**
 * Drive-level ceiling for tools that authorize via primitives other than the
 * canActor* chokepoint (activity, calendar, member listing, roles, triggers):
 * the token's own membership role, AND the actor's user-scoped reach — a drive
 * the user keeps their Imago agent out of, and every drive for someone else's
 * Imago agent (`filterDriveIdsForActor`). Deny-only; a no-op for sessions,
 * unscoped tokens and every other actor.
 */
export async function driveDeniedByAppToken(
  context: ToolExecutionContext,
  driveId: string,
  need: 'view' | 'edit' | 'manage' = 'view',
): Promise<boolean> {
  if (driveOutsideMcpScope(context, driveId)) return true;
  // SEC-2/3: tools that authorize through other primitives still never reach a drive whose org refuses the driver.
  if (!(await passesDriveSignInPolicy(context, driveId))) return true;
  if (need !== 'manage' && (await driveDeniedByModelPolicy(context, driveId))) return true;
  if (await driveDeniedForActor(context, driveId)) return true;
  if (!hasAppTokenCeiling(context)) return false;
  const membership = await getAppDriveMembership(toolActor(context), context.mcpTokenId!, driveId);
  if (!membership) return true;
  // Inherit: no tool-layer ceiling — the key acts as its owner.
  if (membership.role === null) return false;
  if (need === 'manage') {
    return membership.role !== 'OWNER' && membership.role !== 'ADMIN';
  }
  const level = await getAppDriveAccessLevel(toolActor(context), context.mcpTokenId!, driveId);
  if (!level) return true;
  return need === 'edit' ? !level.canEdit : !level.canView;
}

/**
 * The drives among `driveIds` that the acting page agent belongs to: none for someone else's Imago agent, and all of
 * them for a caller that is no membership-scoped agent. The person's own access is a separate question.
 */
export async function drivesOfActingAgent(context: ToolExecutionContext, driveIds: string[]): Promise<string[]> {
  const actor = await resolveActor(context);
  if (actor.kind === 'nobody') return [];
  return actor.kind === 'agent' ? filterAgentDriveIds(actor.agentPageId, driveIds) : driveIds;
}

/**
 * The drives a membership-scoped agent may enumerate: its own drive ids, minus
 * those its membership no longer opens (`drivesOfActingAgent`), those outside the token ceiling (`filterDriveIdsByAppTokenScope`) — and none
 * at all for someone else's Imago agent, which `resolveActingAgentId` sends
 * down this branch — so drive discovery (list_drives, multi_drive_list_agents)
 * never names a drive the gates above would refuse.
 */
export async function filterAgentDriveIdsByActorReach(
  context: ToolExecutionContext,
  driveIds: string[],
): Promise<string[]> {
  return filterDriveIdsByAppTokenScope(context, await drivesOfActingAgent(context, driveIds));
}

/**
 * The drives among `driveIds` the actor's user-scoped reach may enumerate:
 * the invoker's own Imago agent loses the drives the user keeps it out of,
 * someone else's Imago agent loses every drive, any other actor keeps them
 * all. For tools that start from the USER's drives (list_drives' user branch,
 * multi_drive_list_agents, get_activity, multi-drive search) — where an
 * excluded drive would otherwise surface its name, prompt and rows.
 */
export async function filterDriveIdsForActor(
  context: ToolExecutionContext,
  driveIds: string[],
): Promise<string[]> {
  const actor = await resolveActor(context);
  if (actor.kind === 'nobody') return [];
  if (actor.kind !== 'imago' || actor.excludedDriveIds.size === 0) return driveIds;
  return driveIds.filter((driveId) => !actor.excludedDriveIds.has(driveId));
}

/** Whether the actor may not reach `driveId` through user-scoped reach (see `filterDriveIdsForActor`). */
export async function driveDeniedForActor(context: ToolExecutionContext, driveId: string): Promise<boolean> {
  return deniedDrive(await resolveActor(context), driveId);
}

/**
 * `driveDeniedForActor` for a resource that may carry no drive (a driveless
 * Global session): null is the user's own, so only someone else's Imago agent
 * is refused it.
 */
export async function nullableDriveDeniedForActor(
  context: ToolExecutionContext,
  driveId: string | null,
): Promise<boolean> {
  const actor = await resolveActor(context);
  return driveId === null ? actor.kind === 'nobody' : deniedDrive(actor, driveId);
}

/** `driveDeniedForActor` for the drive `pageId` lives in — for checks that run the user's own ACL. */
export async function pageDeniedForActor(context: ToolExecutionContext, pageId: string): Promise<boolean> {
  return deniedPage(await resolveActor(context), pageId);
}

/**
 * Role-aware variant of filterDriveIdsByMcpScope: drops drives outside the
 * token scope, drives where the token's own role grants no view access, drives
 * whose org's sign-in policy refuses the turn's driver, drives whose org does
 * not allow the running model (POL-8), and drives outside the actor's user-scoped
 * reach (`filterDriveIdsForActor`).
 */
export async function filterDriveIdsByAppTokenScope(
  context: ToolExecutionContext,
  driveIds: string[],
): Promise<string[]> {
  const scoped = await filterDriveIdsForActor(context, filterDriveIdsByMcpScope(context, driveIds));
  // Not short-circuited for unscoped callers: driveDeniedByAppToken also drops drives whose org's sign-in policy
  // refuses the turn's driver (SEC-2/3), which every caller is subject to.
  const results = await Promise.all(
    scoped.map(async (driveId) => (await driveDeniedByAppToken(context, driveId, 'view')) ? null : driveId),
  );
  return results.filter((id): id is string => id !== null);
}
