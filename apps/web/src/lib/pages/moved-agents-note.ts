/** The agent pages among pages that move to another drive. */
export interface MovedAgents {
  count: number;
  /** Whether they can be added to the drive they leave again. */
  canReturn: boolean;
  /** How many workflows of the drive they leave use them and are switched off. */
  workflows: number;
}

/** One line for whoever moves them, or '' when no agent moves. */
export function movedAgentsNote({ count, canReturn, workflows }: MovedAgents): string {
  if (count === 0) return '';
  const one = count === 1;
  return `The ${one ? 'agent works' : `${count} agents work`} in the new drive from now on and ${one ? 'loses' : 'lose'} the old one, with ${one ? 'its role' : 'their roles'} and connections there`
    + (canReturn ? `; ${one ? 'it' : 'they'} can be added there again.` : '.')
    + (workflows === 0 ? '' : workflows === 1
      ? ` 1 workflow there that uses ${one ? 'it' : 'them'} is switched off.`
      : ` ${workflows} workflows there that use ${one ? 'it' : 'them'} are switched off.`);
}
