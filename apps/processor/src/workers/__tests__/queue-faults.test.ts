import { EventEmitter } from 'events';
import type PgBoss from 'pg-boss';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { BROKEN_AFTER_MS, FORGET_AFTER_MS, LOG_EVERY_MS, QueueFaults, superviseQueue } from '../queue-faults';

const SECRET = 'postgresql://user:hunter2@db.internal/app {"fileId":"private"}';
const refused = () => Object.assign(new Error(`connect ECONNREFUSED ${SECRET}`), { code: 'ECONNREFUSED' });

let clock = 0;
const log = { warn: vi.fn(), error: vi.fn(), info: vi.fn() };
const alert = vi.fn();
const executeSql = vi.fn();
let boss: PgBoss;
let faults: QueueFaults;

const COMPLETE = ['pull-verify', ['job-1'], null];
const FETCH = ['pull-verify', 1];
const query = (values?: unknown[], text = 'SQL') => boss.getDb().executeSql(text, values as unknown[]);
const pass = (ms: number) => { clock += ms; };

beforeEach(() => {
  vi.clearAllMocks();
  clock = 1_700_000_000_000;
  executeSql.mockReset().mockResolvedValue({ rows: [] });
  const db = { executeSql };
  boss = Object.assign(new EventEmitter(), { getDb: () => db }) as unknown as PgBoss;
  faults = new QueueFaults({ log, alert, now: () => clock });
  superviseQueue(boss, faults);
});

describe('surviving errors', () => {
  it('does not throw when pg-boss emits an error', () => {
    expect(() => boss.emit('error', refused())).not.toThrow();
    expect(log.warn).toHaveBeenCalledWith('Queue error, carrying on: pg-boss failed: ECONNREFUSED');
  });

  it('does not reject when a job result cannot be written, which pg-boss does not await', async () => {
    executeSql.mockRejectedValue(refused());
    await expect(query(COMPLETE)).resolves.toBeUndefined();
    expect(log.warn).toHaveBeenCalledWith('Queue error, carrying on: recording a pull-verify result failed: ECONNREFUSED');
  });

  it('still rejects every other query, so callers like addJob see the failure', async () => {
    executeSql.mockRejectedValue(refused());
    await expect(query([null, 'pull-verify', '{}'])).rejects.toThrow('ECONNREFUSED');
  });
});

describe('logging', () => {
  it.each([
    ['a code', refused(), 'ECONNREFUSED'],
    ['a lost connection', new Error('Connection terminated unexpectedly (Queue: x, Worker: y)'), 'Connection terminated unexpectedly'],
    ['only a message', new TypeError(SECRET), 'TypeError'],
    ['the plain object pg-boss emits for a worker', { message: SECRET, queue: 'x' }, 'unnamed error'],
    ['nothing', undefined, 'unnamed error'],
  ])('names an error with %s and never repeats its message', (_name, error, label) => {
    boss.emit('error', error as Error);
    const line = String(log.warn.mock.calls[0][0]);
    expect(line).toBe(`Queue error, carrying on: pg-boss failed: ${label}`);
  });

  it('writes one line a minute for the same error, saying how many it left out', async () => {
    executeSql.mockRejectedValue(refused());
    for (let i = 0; i < 100; i++) await query(FETCH).catch(() => undefined);
    expect(log.warn).toHaveBeenCalledTimes(1);

    pass(LOG_EVERY_MS);
    await query(FETCH).catch(() => undefined);
    expect(log.warn).toHaveBeenCalledTimes(2);
    expect(log.warn.mock.calls[1][0]).toContain('99 more like it');
  });

  it('counts a failed query once when pg-boss emits the same error', async () => {
    const error = refused();
    executeSql.mockRejectedValue(error);
    await query().catch((caught) => boss.emit('error', caught));
    pass(LOG_EVERY_MS);
    boss.emit('error', new Error('another'));
    expect(log.warn.mock.calls.flat().join()).not.toContain('more like it');
  });
});

describe('noticing a queue that stays broken', () => {
  const failFor = async (ms: number, values?: unknown[]) => {
    executeSql.mockRejectedValue(refused());
    for (let spent = 0; spent <= ms; spent += 2000, pass(2000)) await query(values).catch(() => undefined);
  };

  it('calls a short fault healthy', async () => {
    await failFor(BROKEN_AFTER_MS / 2, FETCH);
    expect(faults.health()).toEqual({ status: 'healthy' });
  });

  it('reports one queue that cannot fetch jobs while the rest works, which pg-boss itself hides', async () => {
    const started = clock;
    for (let spent = 0; spent <= BROKEN_AFTER_MS; spent += 2000, pass(2000)) {
      executeSql.mockRejectedValueOnce(refused());
      await query(FETCH).catch(() => undefined);
      await query(['ingest-file', 1]);
    }
    expect(faults.health()).toEqual({
      status: 'failing',
      since: new Date(started).toISOString(),
      problems: ['fetching pull-verify jobs: ECONNREFUSED'],
    });
  });

  it('reports maintenance failing every two minutes', async () => {
    executeSql.mockRejectedValue(refused());
    await query([120], 'maintain').catch(() => undefined);
    pass(120_000);
    await query([120], 'maintain').catch(() => undefined);
    executeSql.mockResolvedValue({ rows: [] });
    await query(FETCH);
    expect(faults.health().status).toBe('failing');
  });

  it('reports a database that neither answers nor fails', () => {
    pass(BROKEN_AFTER_MS);
    expect(faults.health()).toMatchObject({ status: 'failing', problems: ['the queue database is not answering'] });
  });

  it('reports a lost database in one line, not one per queue', async () => {
    executeSql.mockRejectedValue(refused());
    for (let spent = 0; spent <= BROKEN_AFTER_MS; spent += 2000, pass(2000)) {
      for (const name of ['a', 'b', 'c']) await query([name, 1]).catch(() => undefined);
    }
    expect(faults.health().problems).toEqual(['the queue database is not answering: ECONNREFUSED']);
  });

  it('is healthy again as soon as the failing query works', async () => {
    await failFor(BROKEN_AFTER_MS, FETCH);
    expect(faults.health().status).toBe('failing');
    executeSql.mockResolvedValue({ rows: [] });
    await query(FETCH);
    expect(faults.health()).toEqual({ status: 'healthy' });
  });

  it('forgets a failure that is not repeated', async () => {
    executeSql.mockRejectedValueOnce(refused());
    await query([null, 'x', '{}']).catch(() => undefined);
    pass(FORGET_AFTER_MS + 1);
    executeSql.mockRejectedValueOnce(refused());
    await query([null, 'x', '{}']).catch(() => undefined);
    await query(FETCH);
    expect(faults.health()).toEqual({ status: 'healthy' });
  });

  it('alerts once, without the error message, and says when the queue is back', async () => {
    faults.check();
    expect(alert).not.toHaveBeenCalled();

    await failFor(BROKEN_AFTER_MS, FETCH);
    faults.check();
    faults.check();
    expect(alert).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(alert.mock.calls)).toContain('ECONNREFUSED');
    expect(JSON.stringify(alert.mock.calls)).not.toMatch(/hunter2|private/);

    executeSql.mockResolvedValue({ rows: [] });
    await query(FETCH);
    faults.check();
    expect(log.info).toHaveBeenCalledWith('The job queue is working again');
  });
});
