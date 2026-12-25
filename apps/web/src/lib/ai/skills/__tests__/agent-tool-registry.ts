/**
 * Every tool an agent can be handed, for checking what skill bodies name.
 *
 * `WORKSPACE_TOOL_NAMES` is the PUBLIC workspace count and deliberately leaves
 * out the compute family (`bash`, git/gh, shells), the session family, and the
 * tools the turn pipeline injects outside the registry. A skill that teaches
 * those tools has to be checked against them, so the reference here is the
 * registry as a code-execution deployment builds it, plus the injected ones.
 * Built from the real factories, never a hand list, so a renamed tool fails
 * the body check the moment it is renamed.
 */
import type { Tool } from 'ai';
import { z } from 'zod';
import { buildPageSpaceTools } from '@/lib/ai/core/ai-tools';
import { envApprovalTools } from '@/lib/ai/tools/env-approval-tools';
import { environmentChangeTools } from '@/lib/ai/tools/environment-change-tools';
import { createBrowserTools } from '@/lib/ai/tools/browser-tools';
import { ASK_USER_TOOL_NAME } from '@/lib/ai/tools/ask-user-tools';
import { FINISH_TOOL_NAME } from '@/lib/ai/tools/finish-tool';
import { buildIntegrationToolName } from '@pagespace/lib/integrations/converter/ai-sdk';
import { builtinProviderList } from '@pagespace/lib/integrations/providers/builtin-providers';
import { ASSISTANT_DEFAULT_UNAVAILABLE } from '@pagespace/lib/drive-envs/env-contract';
import { DENIAL_MESSAGES } from '@pagespace/lib/services/sandbox/tool-runners';

/**
 * The browser tools, built by their real factory. `buildPageSpaceTools` adds
 * them only when a browser substrate and signing key are configured, so they
 * are absent in tests. Only the schemas are read here: the deps refuse, so no
 * tool built this way can run.
 */
function browserToolsForSchemaChecks(): Record<string, Tool> {
  const refuse = () => Promise.reject(new Error('browser tools are built for schema checks only'));
  return createBrowserTools({ resolveContext: refuse, gate: refuse, operate: refuse, login: refuse });
}

/**
 * Registry tools with their input schemas: the code-execution registry plus
 * `request_env_approval`, which `local-env-binding.ts` injects only into a
 * conversation that can reach a local machine, and the environment changes it
 * injects only for the person's own assistant.
 */
export const AGENT_TOOLS: Readonly<Record<string, Tool>> = {
  ...buildPageSpaceTools({ codeExecutionEnabled: true }),
  ...envApprovalTools,
  ...environmentChangeTools,
  ...browserToolsForSchemaChecks(),
};

/**
 * Harness tools a body may name that have no registry entry: the deferred-tool
 * pair (`complete-request-builder.ts` builds them per request) and the pausing
 * / finishing tools the chat turn adds.
 */
const HARNESS_TOOL_NAMES = ['tool_search', 'execute_tool', ASK_USER_TOOL_NAME, FINISH_TOOL_NAME];

/**
 * Integration tool names (`int__github__list_repos`), from the built-in
 * provider configs. These are resolved per agent at request time, so a body
 * may name them only as "if you have it" tools; the name itself must still be
 * real.
 */
export const INTEGRATION_TOOL_NAMES: readonly string[] = builtinProviderList.flatMap((provider) =>
  provider.tools.map((t) => buildIntegrationToolName(provider.id, t.id)),
);

export const KNOWN_AGENT_TOOL_NAMES: ReadonlySet<string> = new Set([
  ...Object.keys(AGENT_TOOLS),
  ...HARNESS_TOOL_NAMES,
  ...INTEGRATION_TOOL_NAMES,
]);

/** Top-level parameter names a registry tool accepts, or null for an unknown tool. */
export function toolParameterNames(name: string): readonly string[] | null {
  const tool = AGENT_TOOLS[name];
  if (!tool) return null;
  const schema = z.toJSONSchema(tool.inputSchema as z.ZodType) as { properties?: Record<string, unknown> };
  return Object.keys(schema.properties ?? {});
}

/**
 * Backticked snake_case words a body may use that are not tool names, taken
 * from the same sources the model sees them in: tool PARAMETER names
 * (`repo_url`, `set_upstream`) and the sandbox refusal `reason` words
 * (`session_limit_reached`, `github_over_bash`), which a body teaches the
 * agent to tell apart. Derived, not hand-listed, so a renamed reason or
 * parameter stops being accepted the moment it changes.
 */
export const KNOWN_NON_TOOL_IDENTIFIERS: ReadonlySet<string> = new Set([
  ...Object.keys(AGENT_TOOLS).flatMap((name) => toolParameterNames(name) ?? []),
  ...Object.keys(DENIAL_MESSAGES),
  ASSISTANT_DEFAULT_UNAVAILABLE,
]);
