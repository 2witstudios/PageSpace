/** What a workspace is called when it is started without a name, before it is made unique among its owner's. */
export const IMAGO_WORKSPACE_LABEL = 'Imago';
export const AGENT_WORKSPACE_LABEL = 'Agent';

/**
 * The label a workspace takes from the agent it is started for.
 *
 * Everyone in a shared drive reads the name of a workspace in it. A private agent's title is for the people who may open
 * its page, so there the name is neutral; in the person's own Home only they read it, and it keeps the title. The
 * person's own Imago is named as Imago everywhere: its workspace may be placed in another drive than its page.
 */
export function workspaceLabelOf(
  agent: { title: string | null; isPrivate?: boolean | null },
  { isOwnImago, inOwnHome }: { isOwnImago: boolean; inOwnHome: boolean },
): string {
  if (isOwnImago) return IMAGO_WORKSPACE_LABEL;
  return (inOwnHome || !agent.isPrivate ? agent.title?.trim() : '') || AGENT_WORKSPACE_LABEL;
}
