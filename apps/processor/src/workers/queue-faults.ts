import type PgBoss from 'pg-boss';
import { databaseErrorLabel } from '../utils/error-label';

/**
 * Keeps the processor alive through pg-boss errors, and notices when the queue
 * does not come back (#3561).
 *
 * pg-boss 10 recovers by itself: every worker loop and timer catches its error
 * and tries again, and its pool replaces lost connections. But it reports those
 * errors in three ways, and two of them end the process or tell nobody:
 *
 *  - an `error` event, which Node throws when nobody listens;
 *  - `complete()` and `fail()` after a handler, which it does not await, so a
 *    failed write is an unhandled rejection;
 *  - `fetch()`, whose error it swallows: a queue that can no longer hand out
 *    jobs looks exactly like an empty one.
 *
 * So this listens for the event and also wraps the one function all of
 * pg-boss's SQL goes through.
 */

/** Failing this long, with no success in between, is broken rather than a blip. */
export const BROKEN_AFTER_MS = 2 * 60 * 1000;
/**
 * A failure not repeated for this long no longer counts. It must outlast the
 * slowest thing pg-boss repeats: maintenance, every 2 minutes, which can skip a
 * turn.
 */
export const FORGET_AFTER_MS = 5 * 60 * 1000;
/** The same kind of error is logged at most this often. */
export const LOG_EVERY_MS = 60 * 1000;

export interface QueueHealth {
  status: 'healthy' | 'failing';
  /** When it started failing. */
  since?: string;
  /** What fails and why, in fixed words only: /health is public. */
  problems?: string[];
}

export interface QueueFaultsDeps {
  log: { warn(message: string): void; error(message: string): void; info(message: string): void };
  alert(message: string, context: Record<string, unknown>): void;
  now?: () => number;
}

interface Failure {
  what: string;
  why: string;
  firstAt: number;
  lastAt: number;
}

export class QueueFaults {
  private readonly now: () => number;
  private readonly failures = new Map<string, Failure>();
  private readonly logged = new Map<string, { at: number; suppressed: number }>();
  /** Errors already counted as a failed query, which pg-boss may emit as well. */
  private readonly counted = new WeakSet<object>();
  private lastAnswerAt: number;
  private alerted = false;

  constructor(private readonly deps: QueueFaultsDeps) {
    this.now = deps.now ?? Date.now;
    this.lastAnswerAt = this.now();
  }

  querySucceeded(key: string): void {
    this.lastAnswerAt = this.now();
    this.failures.delete(key);
  }

  queryFailed(key: string, what: string, error: unknown): void {
    if (typeof error === 'object' && error !== null) this.counted.add(error);
    this.record(key, what, error);
  }

  /** An `error` event from pg-boss. */
  emitted(error: unknown): void {
    if (typeof error === 'object' && error !== null && this.counted.has(error)) return;
    this.record('event', 'pg-boss', error);
  }

  private record(key: string, what: string, error: unknown): void {
    const at = this.now();
    const why = databaseErrorLabel(error);
    const earlier = this.failures.get(key);
    const firstAt = earlier && at - earlier.lastAt <= FORGET_AFTER_MS ? earlier.firstAt : at;
    this.failures.set(key, { what, why, firstAt, lastAt: at });

    // A lost database fails every queue every two seconds.
    const last = this.logged.get(why);
    if (last && at - last.at < LOG_EVERY_MS) {
      last.suppressed++;
      return;
    }
    const more = last?.suppressed ? ` (and ${last.suppressed} more like it since the last line)` : '';
    this.deps.log.warn(`Queue error, carrying on: ${what} failed: ${why}${more}`);
    this.logged.set(why, { at, suppressed: 0 });
  }

  health(): QueueHealth {
    const at = this.now();
    const broken = [...this.failures.values()].filter(
      ({ firstAt, lastAt }) => lastAt - firstAt >= BROKEN_AFTER_MS && at - lastAt <= FORGET_AFTER_MS,
    );
    // Workers ask for jobs every two seconds, so silence is a fault too: a hung
    // connection neither answers nor fails.
    const silent = at - this.lastAnswerAt >= BROKEN_AFTER_MS;
    if (broken.length === 0 && !silent) return { status: 'healthy' };

    if (silent) {
      // One line, not one per queue: they all fail together.
      const why = [...this.failures.values()].find(({ lastAt }) => at - lastAt <= FORGET_AFTER_MS)?.why;
      return {
        status: 'failing',
        since: new Date(this.lastAnswerAt).toISOString(),
        problems: [`the queue database is not answering${why ? `: ${why}` : ''}`],
      };
    }
    return {
      status: 'failing',
      since: new Date(Math.min(...broken.map(({ firstAt }) => firstAt))).toISOString(),
      problems: [...new Set(broken.map(({ what, why }) => `${what}: ${why}`))],
    };
  }

  /** Alerts once when the queue stays broken, and says when it is back. */
  check(): void {
    const { status, since, problems } = this.health();
    if (status === 'failing' && !this.alerted) {
      this.alerted = true;
      this.deps.alert('The job queue is not working: uploads are not being processed', { since, problems });
    } else if (status === 'healthy' && this.alerted) {
      this.alerted = false;
      this.deps.log.info('The job queue is working again');
    }
  }
}

/** pg-boss's `complete` and `fail`, the only calls with a list of ids and an output. */
const recordsJobResult = (values: unknown[] = []): boolean => values.length === 3 && Array.isArray(values[1]);
/** pg-boss's `fetch`: a queue name and a batch size. */
const fetchesJobs = (values: unknown[] = []): boolean =>
  values.length === 2 && typeof values[0] === 'string' && typeof values[1] === 'number';

function describeQuery(values?: unknown[]): string {
  if (recordsJobResult(values)) return `recording a ${values?.[0]} result`;
  if (fetchesJobs(values)) return `fetching ${values?.[0]} jobs`;
  return 'a queue query';
}

/** Attach before `boss.start()`, so an error during startup is covered too. */
export function superviseQueue(boss: PgBoss, faults: QueueFaults): void {
  boss.on('error', (error) => faults.emitted(error));

  const db = boss.getDb();
  const execute = db.executeSql.bind(db);
  db.executeSql = async (text, values) => {
    const what = describeQuery(values);
    // pg-boss's statements are fixed text with parameters, so this set is small.
    const key = `${what}\n${text}`;
    try {
      const result = await execute(text, values);
      faults.querySucceeded(key);
      return result;
    } catch (error) {
      faults.queryFailed(key, what, error);
      // Nobody awaits this write. pg-boss reads "no result" as "0 jobs updated";
      // the job stays active until its time limit passes and is then retried,
      // which is what happened after a crash too.
      if (recordsJobResult(values)) return undefined as unknown as { rows: never[] };
      throw error;
    }
  };
}
