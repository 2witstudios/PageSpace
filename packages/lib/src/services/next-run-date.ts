import { CronExpressionParser } from 'cron-parser';

/** When a schedule runs next, after `after` or now. Throws on an expression or timezone that cannot be scheduled. */
export function getNextRunDate(expression: string, timezone: string, after?: Date): Date {
  const interval = CronExpressionParser.parse(expression, {
    tz: timezone,
    currentDate: after ?? new Date(),
  });
  return interval.next().toDate();
}
