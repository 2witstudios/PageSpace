/**
 * @scaffold - migrate.ts Tests
 *
 * migrate.ts is a custom migration runner that executes each migration in its
 * own transaction (fixing PostgreSQL enum ADD VALUE limitations). It runs on
 * getMigrationPool() (Phase 7 of #j44e35jwzlhr54fbmruk3k4i) — NOT the
 * app-throttled `db` — so DDL isn't bounded by the app pool's
 * statement_timeout/lock_timeout. We mock out readMigrationFiles, the pool,
 * and drizzle() to avoid any real database connections, then dynamically
 * import the module to trigger its top-level IIFE.
 */
import { describe, it, expect, vi, beforeEach, afterEach, type MockInstance } from 'vitest';

// Mock readMigrationFiles before importing migrate.ts
const mockReadMigrationFiles = vi.fn();
vi.mock('drizzle-orm/migrator', () => ({
  readMigrationFiles: mockReadMigrationFiles,
}));

// Mock drizzle-orm sql template tag
const mockSqlIdentifier = vi.fn(() => 'identifier');
const mockSqlRaw = vi.fn(() => 'raw');
vi.mock('drizzle-orm', () => ({
  sql: Object.assign(vi.fn(), {
    identifier: mockSqlIdentifier,
    raw: mockSqlRaw,
  }),
}));

// Mock the migration pool (db.ts's getMigrationPool) so no real PG pool is created
const mockPoolEnd = vi.fn().mockResolvedValue(undefined);
const mockPoolQuery = vi.fn();
// The lock query and the billing checks share one connection; `acquired` answers the lock
const mockClient = { query: mockPoolQuery, on: vi.fn(), release: vi.fn() };
const mockGetMigrationPool = vi.fn(() => ({ end: mockPoolEnd, connect: async () => mockClient }));

vi.mock('../db', () => ({
  getMigrationPool: mockGetMigrationPool,
}));

// Mock drizzle(pool) -> the {execute, transaction} surface migration-runner.ts drives
const mockExecute = vi.fn();
const mockTxExecute = vi.fn();
const mockTransaction = vi.fn(async (fn: (tx: { execute: typeof mockTxExecute }) => Promise<void>) => {
  await fn({ execute: mockTxExecute });
});

vi.mock('drizzle-orm/node-postgres', () => ({
  drizzle: vi.fn(() => ({
    execute: mockExecute,
    transaction: mockTransaction,
  })),
}));

const gate = { onUpgrade: false, before: null as string | null };
const mockMoveChats = vi.fn();
const mockSplit = vi.fn((migrations: unknown[]) => ({ first: migrations, rest: [] as unknown[] }));
vi.mock('../chat-move-gate', async (original) => ({
  ...(await original<typeof import('../chat-move-gate')>()),
  CHAT_MOVE_GATE: gate,
  moveChats: mockMoveChats,
  splitMigrations: mockSplit,
}));

describe('migrate.ts', () => {
  let processExitSpy: MockInstance;
  let consoleLogSpy: MockInstance;
  let consoleErrorSpy: MockInstance;

  beforeEach(() => {
    processExitSpy = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);
    consoleLogSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    mockPoolQuery.mockResolvedValue({ rows: [{ acquired: true, present: false }] });
    // Default: no existing migrations in DB
    mockExecute.mockResolvedValue({ rows: [] });
    // Default: no pending migrations
    mockReadMigrationFiles.mockReturnValue([]);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    vi.resetModules();
    mockExecute.mockReset();
    mockTransaction.mockClear();
    mockTxExecute.mockReset();
    mockReadMigrationFiles.mockReset();
    mockGetMigrationPool.mockClear();
    mockPoolQuery.mockReset();
    mockPoolEnd.mockReset().mockResolvedValue(undefined);
  });

  it('runs migrations and exits with 0 on success', async () => {
    mockReadMigrationFiles.mockReturnValue([
      { sql: ['CREATE TABLE test;'], folderMillis: 1000, hash: 'abc123' },
    ]);

    await import('../migrate');
    await vi.waitFor(() => expect(processExitSpy).toHaveBeenCalled());

    expect(mockReadMigrationFiles).toHaveBeenCalledTimes(1);
    expect(mockTransaction).toHaveBeenCalledTimes(1);
    expect(processExitSpy).toHaveBeenCalledWith(0);
  });

  it('refuses a legacy billing database unless the offline cutover is explicit', async () => {
    vi.stubEnv('BILLING_CUTOVER_OFFLINE', '');
    mockPoolQuery.mockResolvedValue({ rows: [{ acquired: true, present: true }] });
    await import('../migrate');
    await vi.waitFor(() => expect(processExitSpy).toHaveBeenCalledWith(1));
    expect(mockTransaction).not.toHaveBeenCalled();
    expect(mockPoolEnd).toHaveBeenCalledTimes(1);
  });

  it('migrates a legacy billing database after the offline cutover is explicit', async () => {
    vi.stubEnv('BILLING_CUTOVER_OFFLINE', 'true');
    mockPoolQuery.mockResolvedValue({ rows: [{ acquired: true, present: true }] });
    mockReadMigrationFiles.mockReturnValue([
      { sql: ['ALTER TABLE test;'], folderMillis: 1000, hash: 'offline' },
    ]);
    await import('../migrate');
    await vi.waitFor(() => expect(processExitSpy).toHaveBeenCalledWith(0));
    expect(mockTransaction).toHaveBeenCalledTimes(1);
    expect(mockPoolEnd).toHaveBeenCalledTimes(1);
  });

  describe('the move of chats', () => {
    const steps: string[] = [];
    const pending = (hash: string) => ({ sql: [hash], folderMillis: 1000, hash });

    beforeEach(() => {
      steps.length = 0;
      Object.assign(gate, { onUpgrade: true, before: '0002_refuses' });
      mockReadMigrationFiles.mockReturnValue([pending('one'), pending('refuses'), pending('later')]);
      mockSplit.mockImplementation((all) => ({ first: all.slice(0, 1), rest: all.slice(1) }));
      mockTransaction.mockImplementation(async () => { steps.push('migration'); });
      mockMoveChats.mockReset().mockImplementation(() => { steps.push('move'); });
    });
    afterEach(() => {
      Object.assign(gate, { onUpgrade: false, before: null });
      mockSplit.mockImplementation((all) => ({ first: all, rest: [] }));
      mockTransaction.mockImplementation(async (fn) => { await fn({ execute: mockTxExecute }); });
    });
    const migrate = async () => {
      await import('../migrate');
      await vi.waitFor(() => expect(processExitSpy).toHaveBeenCalled());
    };

    it('given the Compose files ask for it, should run between the migrations before the check and the check', async () => {
      vi.stubEnv('MOVE_CHATS_DURING_MIGRATE', '1');
      await migrate();
      expect(steps).toEqual(['migration', 'move', 'migration', 'migration']);
      expect(processExitSpy).toHaveBeenCalledWith(0);
    });

    it('given a chat is left, should stop before the check', async () => {
      vi.stubEnv('MOVE_CHATS_DURING_MIGRATE', '1');
      mockMoveChats.mockImplementation(() => { throw new Error('left'); });
      await migrate();
      expect(steps).toEqual(['migration']);
      expect(processExitSpy).toHaveBeenCalledWith(1);
    });

    describe('given nothing asks for the move', () => {
      const chatsLeft = (left: boolean) => mockPoolQuery.mockImplementation(async (query: string) => ({
        rows: [{ acquired: true, present: query.includes("to_regclass('conversations')"), left: left && query.includes("type = 'global'") }],
      }));

      it('and chats are left, should stop before the first migration and say what to do', async () => {
        chatsLeft(true);
        await migrate();
        expect(steps).toEqual([]);
        expect(processExitSpy).toHaveBeenCalledWith(1);
        expect(consoleErrorSpy).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining('Update the Compose file') }));
      });

      it('and none is left, as on a new install, should migrate', async () => {
        chatsLeft(false);
        await migrate();
        expect(steps).toEqual(['migration', 'migration', 'migration']);
      });

      it('because a person moves them, as in production, should warn about what is left and migrate', async () => {
        vi.stubEnv('CHATS_MOVED_BY_HAND', 'true');
        vi.stubEnv('MOVE_CHATS_DURING_MIGRATE', '1');
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        chatsLeft(true);
        await migrate();
        expect(steps).toEqual(['migration', 'migration', 'migration']);
        expect(warn).toHaveBeenCalledWith(expect.stringContaining('still has chats without a page'));
      });
    });

    it('given a release that still has the chats, should not move them', async () => {
      vi.stubEnv('MOVE_CHATS_DURING_MIGRATE', '1');
      gate.onUpgrade = false;
      await migrate();
      expect(steps).toEqual(['migration', 'migration', 'migration']);
    });
  });

  it('runs on the dedicated migration pool (getMigrationPool), not the app-throttled db, and ends it before exiting', async () => {
    mockReadMigrationFiles.mockReturnValue([]);

    await import('../migrate');
    await vi.waitFor(() => expect(processExitSpy).toHaveBeenCalled());

    expect(mockGetMigrationPool).toHaveBeenCalledTimes(1);
    expect(mockPoolEnd).toHaveBeenCalledTimes(1);
  });

  it('reads migrations from the drizzle folder', async () => {
    mockReadMigrationFiles.mockReturnValue([]);

    await import('../migrate');
    await vi.waitFor(() => expect(processExitSpy).toHaveBeenCalled());

    expect(mockReadMigrationFiles).toHaveBeenCalledWith({ migrationsFolder: 'drizzle' });
  });

  it('logs migration progress messages', async () => {
    mockReadMigrationFiles.mockReturnValue([]);

    await import('../migrate');
    await vi.waitFor(() => expect(processExitSpy).toHaveBeenCalled());

    expect(consoleLogSpy).toHaveBeenCalledWith(expect.stringContaining('Running migrations'));
  });

  it('logs "Not set" when DATABASE_URL is not set', async () => {
    mockReadMigrationFiles.mockReturnValue([]);
    const originalDatabaseUrl = process.env.DATABASE_URL;
    delete process.env.DATABASE_URL;

    await import('../migrate');
    await vi.waitFor(() => expect(processExitSpy).toHaveBeenCalled());

    if (originalDatabaseUrl !== undefined) {
      process.env.DATABASE_URL = originalDatabaseUrl;
    }

    const logCalls = consoleLogSpy.mock.calls;
    const dbUrlCall = logCalls.find((args) => args[0] === 'DATABASE_URL:');
    expect(dbUrlCall).toBeDefined();
    expect(dbUrlCall?.[1]).toBe('Not set');
  });

  it('calls process.exit(1) and logs error when migration fails', async () => {
    const migrationError = new TypeError('db.execute is not a function');
    mockExecute.mockRejectedValueOnce(migrationError);

    await import('../migrate');
    await vi.waitFor(() => expect(processExitSpy).toHaveBeenCalled());

    expect(consoleErrorSpy).toHaveBeenCalledWith(expect.any(Error));
    expect(processExitSpy).toHaveBeenCalledWith(1);
  });

  it('given migration fails, should still end the pool (finally, not just the success path)', async () => {
    const migrationError = new TypeError('db.execute is not a function');
    mockExecute.mockRejectedValueOnce(migrationError);

    await import('../migrate');
    await vi.waitFor(() => expect(processExitSpy).toHaveBeenCalled());

    expect(mockPoolEnd).toHaveBeenCalledTimes(1);
  });
});
