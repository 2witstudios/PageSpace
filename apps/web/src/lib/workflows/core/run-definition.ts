/**
 * What a workflow's run does, as data, so the server and the forms agree on whether an edit changes it. Pure: the
 * forms use it too. What follows from a change is in ../run-definition.ts.
 */
import type { WorkflowStep } from '@pagespace/db/schema/workflows';
import { resolveSteps } from './step-plan';

/** What an automation saved without a prompt of its own tells its agent: the prompt column is never empty. */
export const DEFAULT_TRIGGER_PROMPT = 'Execute instructions from linked page.';

/** What an AI tool adds to its result when its edit made the automation run as the person it acts for. */
export const RUNS_AS_SAVER_NOTE = 'It now runs as the user who made this change, with their access and sign-ins.';

export interface RunDefinition {
  agentPageId: string | null;
  prompt: string;
  steps: WorkflowStep[] | null;
  instructionPageId: string | null;
  contextPageIds: string[] | null;
}

/** JSON with every object's keys in order: the database returns a step's arguments in an order of its own. */
const stable = (value: unknown): string => JSON.stringify(value, (_key, inner: unknown) =>
  inner !== null && typeof inner === 'object' && !Array.isArray(inner)
    ? Object.fromEntries(Object.entries(inner).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
    : inner);

/** The parts of a definition in the form a run uses them, so two ways of storing the same run compare equal. */
const normalized = (definition: RunDefinition) => stable({
  agentPageId: definition.agentPageId,
  steps: resolveSteps(definition).map((step) => step.kind === 'ai'
    ? { kind: step.kind, prompt: step.prompt.trim(), agentPageId: step.agentPageId ?? definition.agentPageId }
    : { kind: step.kind, toolName: step.toolName, args: step.args }),
  instructionPageId: definition.instructionPageId,
  contextPageIds: [...new Set(definition.contextPageIds ?? [])].sort(),
});

export const sameRunDefinition = (a: RunDefinition, b: RunDefinition): boolean => normalized(a) === normalized(b);
