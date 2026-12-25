/**
 * What a workflow's run does, and whether an edit changes it.
 *
 * A run acts as one person: the workflow's creator, or the scheduler of a calendar trigger. Whoever changes what the
 * run does (agent, prompt, instruction page, context pages, steps) becomes that person. Saving the same values again,
 * or changing only the name, schedule or paused state, leaves it as it was. An owner-left workflow ([D-OW-36]) is
 * never taken over by an edit: only an Owner or Admin's reassignment gives it a new person.
 */
import { isDeepStrictEqual } from 'node:util';
import type { db as DbType } from '@pagespace/db/db';
import { eq } from '@pagespace/db/operators';
import { workflows, type WorkflowStep } from '@pagespace/db/schema/workflows';
import { automationRunOwner, type AutomationOwnership } from '@pagespace/lib/permissions/automation-ownership';
import { resolveSteps } from './core/step-plan';

type Tx = Parameters<Parameters<typeof DbType.transaction>[0]>[0];

export interface RunDefinition {
  agentPageId: string | null;
  prompt: string;
  steps: WorkflowStep[] | null;
  instructionPageId: string | null;
  contextPageIds: string[] | null;
}

/** The parts of a definition in the form a run uses them, so two ways of storing the same run compare equal. */
function normalized(definition: RunDefinition) {
  return {
    agentPageId: definition.agentPageId,
    steps: resolveSteps(definition).map((step) => step.kind === 'ai'
      ? { kind: step.kind, prompt: step.prompt.trim(), agentPageId: step.agentPageId ?? definition.agentPageId }
      : { kind: step.kind, toolName: step.toolName, args: step.args }),
    instructionPageId: definition.instructionPageId,
    contextPageIds: [...new Set(definition.contextPageIds ?? [])].sort(),
  };
}

/** Whether saving `edit` over `current` gives the run to the person saving. Fields left out or undefined are kept. */
export function editTakesOver(current: RunDefinition & AutomationOwnership, edit: { [K in keyof RunDefinition]?: RunDefinition[K] | undefined }): boolean {
  if (!automationRunOwner(current).runs) return false;
  const next: RunDefinition = {
    agentPageId: edit.agentPageId === undefined ? current.agentPageId : edit.agentPageId,
    prompt: edit.prompt === undefined ? current.prompt : edit.prompt,
    steps: edit.steps === undefined ? current.steps : edit.steps,
    instructionPageId: edit.instructionPageId === undefined ? current.instructionPageId : edit.instructionPageId,
    contextPageIds: edit.contextPageIds === undefined ? current.contextPageIds : edit.contextPageIds,
  };
  return !isDeepStrictEqual(normalized(current), normalized(next));
}

/** Read a workflow's definition and person, holding its row until the edit is written: two edits can't mix the two. */
export async function lockWorkflowForEdit(tx: Tx, workflowId: string): Promise<(RunDefinition & AutomationOwnership) | null> {
  const [current] = await tx
    .select({
      agentPageId: workflows.agentPageId,
      prompt: workflows.prompt,
      steps: workflows.steps,
      instructionPageId: workflows.instructionPageId,
      contextPageIds: workflows.contextPageIds,
      createdBy: workflows.createdBy,
      ownerLeftAt: workflows.ownerLeftAt,
    })
    .from(workflows)
    .where(eq(workflows.id, workflowId))
    .for('update');
  return current ?? null;
}
