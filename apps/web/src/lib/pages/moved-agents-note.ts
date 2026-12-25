/** The agent pages among pages that move to another drive. */
export interface MovedAgents {
  count: number;
  /** Whether they can be added to the drive they leave again. */
  canReturn: boolean;
}

/** One line for whoever moves them, or '' when no agent moves. */
export function movedAgentsNote({ count, canReturn }: MovedAgents): string {
  if (count === 0) return '';
  const one = count === 1;
  return `The ${one ? 'agent works' : `${count} agents work`} in the new drive from now on and ${one ? 'loses' : 'lose'} the old one, with its connections`
    + (canReturn ? `; you can add ${one ? 'it' : 'them'} there again.` : '.');
}
