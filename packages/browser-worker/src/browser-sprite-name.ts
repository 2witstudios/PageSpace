/**
 * Sprite names for browser machines — deterministic, so every web instance
 * finds the same Sprite for the same agent without shared state. The name
 * becomes ONE DNS label together with the org suffix
 * (`<name>-<org>.sprites.app`), so it stays within 48 characters, the same
 * budget `sandbox-client/sprites.ts` uses for agent sandboxes.
 */
export const BROWSER_SPRITE_NAME_MAX = 48;

const label = (id: string): string => id.toLowerCase().replace(/[^a-z0-9-]/g, '-');

/** Legacy per-session name (a Sprite per session, destroyed after it). */
export const browserSpriteName = (sessionId: string): string =>
  `bws-${label(sessionId).replace(/^bws-+/, '')}`.slice(0, BROWSER_SPRITE_NAME_MAX);

/**
 * The Sprite for slot `slot` of an agent's browser machine. Slots let one
 * agent run a few conversations' browsers at once, each in its own VM; the
 * slot suffix is kept whole however long the id, so two slots never share a
 * name.
 */
/** Every browser machine Sprite's name starts with this (and nothing else's does). */
export const BROWSER_MACHINE_SPRITE_PREFIX = 'bwm-';

export const browserMachineSpriteName = (machineId: string, slot: number): string => {
  const suffix = `-${slot}`;
  return `${`${BROWSER_MACHINE_SPRITE_PREFIX}${label(machineId).replace(/^bwm-+/, '')}`.slice(0, BROWSER_SPRITE_NAME_MAX - suffix.length)}${suffix}`;
};
