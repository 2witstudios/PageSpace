import cronstrue from 'cronstrue';

/**
 * A schedule in words. Kept apart from cron-utils so the shell can name a schedule without
 * loading the cron parser and its date library.
 */
export function getHumanReadableCron(expression: string): string {
  try {
    return cronstrue.toString(expression, { use24HourTimeFormat: false });
  } catch {
    return expression;
  }
}
