import type { ProviderResult } from './provider-factory';
import type { ModelKeySource } from './model-key-source';
import type { ToolExecutionContext } from './types';
import { DEFAULT_MODEL, DEFAULT_PROVIDER, resolveProviderModel } from './ai-providers-config';

/** A run's resolved provider and model, as the provider factory names them, and whose key it runs on. */
export type AgentRunModel = Pick<ProviderResult, 'provider' | 'modelName' | 'keySource'>;

/** What a model run's tool context carries about the model it runs (see toolModelContext). */
export interface ToolModelContext {
  aiProvider: string;
  aiModel: string;
  runsModel: true;
  modelKeySource: 'managed' | 'user_key';
}

/**
 * POL-8: the model a run's tools are judged by — the provider and model the provider factory RESOLVED for the run (an
 * agent with no model is the default it fell back to), never a raw agent setting or the caller's. Marked as a model
 * run, so a context that loses the pair is refused at the tool boundary (actor-permissions.ts) rather than passed.
 * Every tool context built for a model run takes its model from here — and, with it, whose key the run is on, so a run
 * on the person's own key (ADR 0009) has its org-drive reads refused at the same boundary.
 */
export function toolModelContext(resolved: AgentRunModel): ToolModelContext {
  return { aiProvider: resolved.provider, aiModel: resolved.modelName, runsModel: true, modelKeySource: resolved.keySource ?? 'managed' };
}

/**
 * The pair an agent's run resolves, for a caller that must judge it before the run builds its provider (a channel
 * mention injecting commands into ask_agent): the agent's own pair, else the default — ask_agent's selection — through
 * the provider factory's own resolver, so it is the pair the factory then runs.
 */
export function agentRunModel(agent: { aiProvider: string | null; aiModel: string | null }): AgentRunModel {
  const { provider, model } = resolveProviderModel(agent.aiProvider || DEFAULT_PROVIDER, agent.aiModel || DEFAULT_MODEL);
  return { provider, modelName: model };
}

/**
 * BYOK (ADR 0009): whose key the content a tool context carries was made on — what a run it starts (a consult, a
 * session worker, an image) or a transcript it reads must agree with. The model run's own key; else the key a gate
 * decided for a person-triggered run (a channel mention); else, for any run that judges a model but names no key
 * (voice, on PageSpace's OpenAI key), PageSpace's key. Undefined only for a context that runs no model at all.
 */
export function upstreamKeySource(
  context: Pick<ToolExecutionContext, 'modelKeySource' | 'gatedKeySource' | 'runsModel' | 'aiProvider' | 'aiModel'> | undefined,
): ModelKeySource | undefined {
  if (context === undefined) return undefined;
  if (context.modelKeySource !== undefined) return context.modelKeySource;
  if (context.gatedKeySource !== undefined) return context.gatedKeySource;
  return context.runsModel || context.aiProvider || context.aiModel ? 'managed' : undefined;
}
