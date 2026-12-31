/**
 * THE PAGESPACE TOOLS A PAGE AGENT HAS IN ONE CONVERSATION, for a typed message and a voice call alike: its saved
 * list, narrowed by what the deployment, the payer's plan and the person's composer switches allow.
 *
 * Image generation is the composer's to give, whatever the saved list says. Web search is a tool like any other here:
 * the saved list decides it, and an agent with no saved list has it.
 */
import type { ToolSet } from 'ai';
import type { AccessActor } from '@pagespace/lib/permissions/access-actor';
import { hasUsableLoginAccount } from '@/lib/agent-accounts/login-account-availability';
import { shouldExposeImageGen } from '@/lib/ai/core/image-gen-access';
import { resolveSandboxToolEligibilityForConversation } from '@/lib/ai/core/sandbox-tool-eligibility';
import {
  filterToolsForAgentAccounts,
  filterToolsForAgentAllowlist,
  filterToolsForLoginAccounts,
  filterToolsForMcpScope,
  filterToolsForReadOnly,
  filterToolsForSandboxEnablement,
  filterToolsForSandboxTier,
} from '@/lib/ai/core/tool-filtering';
import { filterToolsForPresentation, type PresentationHost } from './presentation-policy';

export interface PageAgentToolSettings {
  pageId: string;
  /** null = never restricted; [] = every PageSpace tool switched off. */
  enabledTools: string[] | null;
  /** The per-agent sandbox switch, which the saved list cannot re-open. */
  sandboxEnabled: boolean;
}

/** The composer's switches, as the client sends them with a message or a call. */
export interface ComposerToolSwitches {
  readOnly: boolean;
  /** Imago's web search. A page agent's saved list decides its own. */
  webSearch: boolean;
  imageGen: boolean;
}

export async function selectPageAgentTools({
  registry, agent, switches, conversationId, actor, isAdmin, driveScoped, presentationHost, addSavedTools, onStep,
}: {
  registry: ToolSet;
  agent: PageAgentToolSettings;
  switches: Omit<ComposerToolSwitches, 'webSearch'>;
  conversationId: string | undefined;
  actor: AccessActor;
  isAdmin: boolean;
  /** The caller's credential is limited to some drives: account-level tools are not offered. */
  driveScoped: boolean;
  presentationHost: PresentationHost;
  /** Adds the caller's own callable tools, which run through the sandbox tools that survived. */
  addSavedTools?: (tools: ToolSet) => Promise<ToolSet>;
  onStep?: (step: 'sandbox_eligibility' | 'callable_tools_loaded') => void;
}): Promise<ToolSet> {
  const { generate_image: imageGen, ...rest } = filterToolsForReadOnly(
    filterToolsForMcpScope(filterToolsForPresentation(registry, presentationHost), driveScoped),
    switches.readOnly,
  ) as ToolSet;

  let tools = filterToolsForAgentAccounts(filterToolsForAgentAllowlist(rest, agent.enabledTools)) as ToolSet;

  // The payer's plan is asked only for an agent with the sandbox on: most never touch it. The payer is the bound
  // session's owner, and a conversation with no session is not eligible (it is never given one here). Showing tools
  // that would only answer `tier_ineligible` is what this avoids; the per-call check stays the boundary.
  const tierEligible = agent.sandboxEnabled
    ? await resolveSandboxToolEligibilityForConversation(conversationId, 'page', actor)
    : false;
  onStep?.('sandbox_eligibility');
  tools = filterToolsForSandboxTier(filterToolsForSandboxEnablement(tools, agent.sandboxEnabled), tierEligible) as ToolSet;
  if ('browser_login' in tools) {
    tools = filterToolsForLoginAccounts(tools, await hasUsableLoginAccount({ actor, owner: { kind: 'agent_page', agentPageId: agent.pageId } })) as ToolSet;
  }
  if (addSavedTools) tools = await addSavedTools(tools);
  onStep?.('callable_tools_loaded');

  if (imageGen && shouldExposeImageGen({ imageGenEnabled: switches.imageGen, isAdmin, hasToolDef: true })) {
    tools = { ...tools, generate_image: imageGen };
  }
  return tools;
}
