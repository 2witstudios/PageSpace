import { DEFAULT_TRIGGER_PROMPT, sameRunDefinition } from '@/lib/workflows/core/run-definition';
import type { AgentTriggerValue } from './AgentTriggerSection';

/** Whether saving `next` over a trigger's saved setup changes what its run does. */
export function changesTrigger(saved: AgentTriggerValue, next: AgentTriggerValue): boolean {
  const definition = (value: AgentTriggerValue) => ({ ...value, prompt: value.prompt.trim() || DEFAULT_TRIGGER_PROMPT, steps: null });
  return !sameRunDefinition(definition(saved), definition(next));
}

/** Said before saving when the edit moves an automation from someone else to the person saving. */
export function RunsAsSaverNotice() {
  return <p role="status" className="text-xs text-muted-foreground">After you save, this will run as you, with your access and sign-ins.</p>;
}
