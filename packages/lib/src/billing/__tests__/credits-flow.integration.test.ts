/**
 * credits-flow.integration.test — end-to-end proof of the prepaid AI-credits money
 * path. Unlike the per-shell unit tests (which hand-build a bespoke db chain for the
 * single function under test), this drives the REAL billing functions —
 * applyStripeFunding, canConsumeAI, consumeCredits, backfillCredits — wired together
 * over ONE shared in-memory database. Each test exercises fund → gate → consume →
 * reconcile as a sequence and asserts the balance + ledger after every stage, so a
 * regression in any single stage (e.g. a funding row left 'pending' and clawed back,
 * a lost sub-cent carry, a dropped shortfall) fails the whole-system contract here.
 *
 * The fake DB below is a faithful-enough model of the Drizzle surface these shells
 * use: insert/onConflict(DoNothing|DoUpdate)/returning, select/from/leftJoin/where/
 * limit/for('update'), update/set/where, and transaction(). It enforces the real
 * uniqueness arbiters (stripeRef, usage-scoped aiUsageLogId, balance userId) and the
 * balance CHECK invariants (cents >= 0, pendingMillicents in [0,1000)) so the tests
 * catch the exact bugs the remediation fixed.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

// ── A column reference the fake operators/select can resolve against a row ────────
type Col = { __col: true; table: TableKey; name: string };
type TableKey = 'wallets' | 'creditLedger' | 'creditHolds' | 'users' | 'aiUsageLogs' | 'subscriptions' | 'agentIdentities';

interface Row { [k: string]: unknown }
type Store = Record<TableKey, Row[]>;

type Pred =
  | { kind: 'eq'; col: Col; val: unknown }
  | { kind: 'lt'; col: Col; val: unknown }
  | { kind: 'gt'; col: Col; val: unknown }
  | { kind: 'gte'; col: Col; val: unknown }
  | { kind: 'inArray'; col: Col; vals: unknown[] }
  | { kind: 'notInArray'; col: Col; vals: unknown[] }
  | { kind: 'isNull'; col: Col }
  | { kind: 'and'; parts: Pred[] }
  | { kind: 'or'; parts: Pred[] }
  | { kind: 'sql'; values?: unknown[] };

// ── Hoisted shared state: one store + one fake db, shared by all four real shells ─
const H = vi.hoisted(() => {
  const store: Store = { wallets: [], creditLedger: [], creditHolds: [], users: [], aiUsageLogs: [], subscriptions: [], agentIdentities: [] };

  const col = (table: TableKey, name: string): Col => ({ __col: true, table, name });
  const cols = (table: TableKey, names: string[]): Record<string, Col> & { __table: TableKey } => {
    const t: Record<string, unknown> = { __table: table };
    for (const n of names) t[n] = col(table, n);
    return t as Record<string, Col> & { __table: TableKey };
  };

  // The personal root wallet is the row that was credit_balances (X-5).
  const wallets = cols('wallets', [
    'id', 'ownerType', 'userId', 'orgId', 'subjectType', 'subjectId', 'parentWalletId',
    'monthlyRemainingCents', 'monthlyAllowanceCents', 'topupRemainingCents',
    'pendingMillicents', 'debtCents', 'monthlyPeriodStart', 'monthlyPeriodEnd', 'updatedAt',
  ]);
  const creditLedger = cols('creditLedger', [
    'id', 'userId', 'walletId', 'entryType', 'bucket', 'amountCents', 'appliedCents', 'chargeMillicents',
    'aiUsageLogId', 'realCostCents', 'markupBps', 'stripeRef', 'paidCents', 'consumeStatus',
    'reconcileGenerationKey', 'spendKind', 'fallbackFromWalletId', 'automationRef', 'createdAt',
  ]);
  const creditHolds = cols('creditHolds', ['id', 'userId', 'walletId', 'fallbackFromWalletId', 'estCents', 'aiUsageLogId', 'spendKind', 'createdAt', 'expiresAt']);
  // accountType + agent_identities: the gate's account read (readGateAccount) and the
  // funding path's user resolution both project them, and a missing users row now
  // fails closed — so the fake must model the real account shape.
  const users = cols('users', ['id', 'stripeCustomerId', 'subscriptionTier', 'accountType']);
  const agentIdentities = cols('agentIdentities', ['userId', 'ownerUserId', 'revokedAt']);
  const subscriptions = cols('subscriptions', ['id', 'userId', 'status', 'gifted', 'stripePriceId']);
  const aiUsageLogs = cols('aiUsageLogs', [
    'id', 'userId', 'cost', 'timestamp', 'success', 'provider', 'source', 'walletId', 'automationRef',
    'metadata', 'reconcileStatus', 'reconcileAttempts', 'reconciledAt', 'unattributedAt', 'keySource',
  ]);

  // ── operators ───────────────────────────────────────────────────────────────
  const eq = (col: Col, val: unknown): Pred => ({ kind: 'eq', col, val });
  const lt = (col: Col, val: unknown): Pred => ({ kind: 'lt', col, val });
  const gt = (col: Col, val: unknown): Pred => ({ kind: 'gt', col, val });
  const gte = (col: Col, val: unknown): Pred => ({ kind: 'gte', col, val });
  const inArray = (col: Col, vals: unknown[]): Pred => ({ kind: 'inArray', col, vals });
  const notInArray = (col: Col, vals: unknown[]): Pred => ({ kind: 'notInArray', col, vals });
  const isNull = (col: Col): Pred => ({ kind: 'isNull', col });
  const and = (...parts: Pred[]): Pred => ({ kind: 'and', parts });
  const or = (...parts: Pred[]): Pred => ({ kind: 'or', parts });
  // Capture interpolated operands so an `update().set()` value like
  // sql`${wallets.debtCents} + ${shortfall}` can be evaluated per-row. Used as
  // a predicate (where) it still just passes (kind 'sql' -> true in evalPred).
  const sqlTag = (_strings?: TemplateStringsArray, ...values: unknown[]): Pred => ({ kind: 'sql', values });

  // ── predicate evaluation against a join context {tableKey: row | null} ────────
  type Ctx = Partial<Record<TableKey, Row | null>>;
  const resolve = (c: Col, ctx: Ctx): unknown => {
    const r = ctx[c.table];
    return r ? r[c.name] : undefined;
  };
  const num = (v: unknown): number => (v instanceof Date ? v.getTime() : (v as number));
  const isCol = (v: unknown): v is Col => typeof v === 'object' && v !== null && (v as Col).__col === true;
  // An operand may be a literal OR another column (join conditions compare two columns).
  const operand = (v: unknown, ctx: Ctx): unknown => (isCol(v) ? resolve(v, ctx) : v);
  const evalPred = (p: Pred | undefined, ctx: Ctx): boolean => {
    if (!p) return true;
    switch (p.kind) {
      case 'eq': return resolve(p.col, ctx) === operand(p.val, ctx);
      case 'lt': { const a = resolve(p.col, ctx); const b = operand(p.val, ctx); return a != null && b != null && num(a) < num(b); }
      case 'gt': { const a = resolve(p.col, ctx); const b = operand(p.val, ctx); return a != null && b != null && num(a) > num(b); }
      case 'gte': { const a = resolve(p.col, ctx); const b = operand(p.val, ctx); return a != null && b != null && num(a) >= num(b); }
      case 'inArray': return p.vals.includes(resolve(p.col, ctx));
      case 'notInArray': return !p.vals.includes(resolve(p.col, ctx));
      case 'isNull': return resolve(p.col, ctx) == null;
      case 'and': return p.parts.every((q) => evalPred(q, ctx));
      case 'or': return p.parts.some((q) => evalPred(q, ctx));
      case 'sql': return true;
    }
  };

  // Evaluate an `update().set()` SQL expression against the row being updated. The only
  // shape the shells use is additive — sql`${col} + ${n}` (the debt increment) — so we
  // resolve each operand (Col -> row value, else literal) and sum them.
  const isSqlExpr = (v: unknown): v is { kind: 'sql'; values?: unknown[] } =>
    typeof v === 'object' && v !== null && (v as { kind?: string }).kind === 'sql';
  const evalSqlExpr = (expr: { values?: unknown[] }, row: Row): number =>
    (expr.values ?? []).reduce<number>((sum, v) => {
      const operand = isCol(v) ? resolve(v, { [v.table]: row } as Ctx) : v;
      return sum + Number(operand ?? 0);
    }, 0);

  // ── id generator (deterministic; not Date/random) ─────────────────────────────
  let seq = 0;
  const nextId = (prefix: string): string => `${prefix}_${++seq}`;

  const applyDefaults = (table: TableKey, v: Row): Row => {
    if (table === 'creditLedger') {
      return {
        appliedCents: null, chargeMillicents: null, aiUsageLogId: null, realCostCents: null,
        stripeRef: null, paidCents: null, reconcileGenerationKey: null, markupBps: 15000, consumeStatus: 'pending',
        id: nextId('led'), createdAt: new Date(),
        ...v,
      };
    }
    if (table === 'wallets') {
      return {
        id: nextId('w'), ownerType: 'user', orgId: null, subjectType: null, subjectId: null, parentWalletId: null,
        monthlyRemainingCents: 0, monthlyAllowanceCents: 0, topupRemainingCents: 0,
        pendingMillicents: 0, debtCents: 0, monthlyPeriodStart: null, monthlyPeriodEnd: null,
        updatedAt: new Date(),
        ...v,
      };
    }
    if (table === 'creditHolds') {
      return { id: nextId('hold'), aiUsageLogId: null, createdAt: new Date(), ...v };
    }
    return { ...v };
  };

  // Detect an existing row that collides with `row` under the conflict arbiter
  // implied by `target`. Mirrors the real partial unique indexes.
  const conflictRow = (table: TableKey, target: Col, row: Row): Row | undefined => {
    // wallets_personal_root_unique: one (ownerType 'user', no subject, no parent) row per user.
    if (table === 'wallets' && target.name === 'userId') {
      const isRoot = (r: Row) => r.ownerType === 'user' && r.subjectType == null && r.parentWalletId == null;
      return isRoot(row) ? store.wallets.find((r) => isRoot(r) && r.userId === row.userId) : undefined;
    }
    if (table === 'creditLedger' && target.name === 'stripeRef') {
      return row.stripeRef == null
        ? undefined
        : store.creditLedger.find((r) => r.stripeRef === row.stripeRef);
    }
    if (table === 'creditLedger' && target.name === 'aiUsageLogId') {
      return row.aiUsageLogId == null
        ? undefined
        : store.creditLedger.find((r) => r.aiUsageLogId === row.aiUsageLogId && r.entryType === 'usage');
    }
    if (table === 'creditLedger' && target.name === 'reconcileGenerationKey') {
      return row.reconcileGenerationKey == null
        ? undefined
        : store.creditLedger.find((r) => r.reconcileGenerationKey === row.reconcileGenerationKey);
    }
    return undefined;
  };

  // WAL-5 / 0305: credit_ledger and credit_holds walletId is NOT NULL and references wallets.
  const enforceWalletRef = (table: TableKey, r: Row): void => {
    if (table !== 'creditLedger' && table !== 'creditHolds') return;
    if (r.walletId == null) throw new Error(`NOT NULL violation: ${table}.walletId`);
    if (!store.wallets.some((w) => w.id === r.walletId)) throw new Error(`FK violation: ${table}.walletId ${String(r.walletId)}`);
  };

  const enforceBalanceInvariants = (r: Row): void => {
    for (const f of ['monthlyRemainingCents', 'monthlyAllowanceCents', 'topupRemainingCents', 'debtCents']) {
      if ((r[f] as number) < 0) throw new Error(`CHECK violation: ${f} < 0 (${r[f]})`);
    }
    const pm = r.pendingMillicents as number;
    if (pm < 0 || pm >= 1000) throw new Error(`CHECK violation: pendingMillicents out of range (${pm})`);
  };

  const project = (proj: Record<string, Col> | undefined, ctx: Ctx, primary: Row): Row => {
    if (!proj) return primary;
    const out: Row = {};
    for (const [alias, c] of Object.entries(proj)) out[alias] = resolve(c, ctx);
    return out;
  };

  // ── select builder ────────────────────────────────────────────────────────────
  // Aggregate projection: any projected value that isn't a plain Col is a SQL
  // expression (e.g. the gate's coalesce(sum(estCents)) / count(*) hold tally).
  const isAggregate = (proj?: Record<string, unknown>): boolean =>
    !!proj && Object.values(proj).some((v) => !isCol(v));

  function makeSelect(proj?: Record<string, Col>) {
    let baseKey: TableKey;
    let joinKey: TableKey | undefined;
    let joinPred: Pred | undefined;
    let wherePred: Pred | undefined;
    let orderCol: Col | undefined;

    const run = (limit?: number): Row[] => {
      const contexts: { ctx: Ctx; primary: Row }[] = [];
      for (const base of store[baseKey]) {
        if (joinKey) {
          const matches = store[joinKey].filter((cand) =>
            evalPred(joinPred, { [baseKey]: base, [joinKey!]: cand } as Ctx));
          if (matches.length === 0) {
            contexts.push({ ctx: { [baseKey]: base, [joinKey]: null } as Ctx, primary: base });
          } else {
            for (const m of matches) contexts.push({ ctx: { [baseKey]: base, [joinKey]: m } as Ctx, primary: base });
          }
        } else {
          contexts.push({ ctx: { [baseKey]: base } as Ctx, primary: base });
        }
      }
      const filtered = contexts.filter((c) => evalPred(wherePred, c.ctx));
      if (isAggregate(proj)) {
        // The daily-cap query: coalesce(sum(chargeMillicents),0) AS chargedMc.
        if (proj && 'chargedMc' in proj) {
          const chargedMc = filtered.reduce((s, c) => s + ((c.primary.chargeMillicents as number) ?? 0), 0);
          return [{ chargedMc }];
        }
        // The gate's hold tally: coalesce(sum(estCents),0) AS reserved, count(*) AS inFlight.
        const reserved = filtered.reduce((s, c) => s + ((c.primary.estCents as number) ?? 0), 0);
        return [{ reserved, inFlight: filtered.length }];
      }
      if (orderCol) {
        const oc = orderCol;
        filtered.sort((a, b) => String(resolve(oc, a.ctx)).localeCompare(String(resolve(oc, b.ctx))));
      }
      const limited = limit == null ? filtered : filtered.slice(0, limit);
      return limited.map((c) => project(proj, c.ctx, c.primary));
    };

    const api = {
      from(tbl: { __table: TableKey }) { baseKey = tbl.__table; return api; },
      leftJoin(tbl: { __table: TableKey }, on: Pred) { joinKey = tbl.__table; joinPred = on; return api; },
      where(p: Pred) { wherePred = p; return api; },
      orderBy(c: Col) { orderCol = c; return api; },
      limit(n: number) { return Promise.resolve(run(n)); },
      for(_mode: string) { return api; }, // return api so .for('update').limit(n) chains
      // Awaitable terminal: `await select(...).from(...).where(...)` (the gate's hold
      // aggregate ends at .where with no .limit/.for) resolves the rows here.
      then(res: (v: Row[]) => void, rej?: (e: unknown) => void) {
        try { res(run()); } catch (e) { rej?.(e); }
      },
    };
    return api;
  }

  // ── insert builder ────────────────────────────────────────────────────────────
  function makeInsert(tbl: { __table: TableKey }) {
    const table = tbl.__table;
    return {
      values(v: Row) {
        const row = applyDefaults(table, v);
        let done = false;

        const plainInsert = (): Row => {
          if (done) return row; done = true;
          enforceWalletRef(table, row); if (table === 'wallets') enforceBalanceInvariants(row);
          store[table].push(row);
          return row;
        };

        // insert ... on conflict do nothing [returning]
        const onConflictDoNothing = (arb?: { target?: Col; where?: Pred }) => {
          let inserted: Row | undefined;
          const exec = (): Row[] => {
            if (done) return inserted ? [inserted] : [];
            done = true;
            const target = arb?.target;
            const clash = target ? conflictRow(table, target, row) : undefined;
            if (clash) return [];
            enforceWalletRef(table, row); if (table === 'wallets') enforceBalanceInvariants(row);
            store[table].push(row);
            inserted = row;
            return [row];
          };
          return {
            returning(proj?: Record<string, Col>) {
              const rows = exec();
              return Promise.resolve(rows.map((r) => project(proj, { [table]: r } as Ctx, r)));
            },
            then(res: (v: unknown) => void, rej?: (e: unknown) => void) {
              try { exec(); res(undefined); } catch (e) { rej?.(e); }
            },
          };
        };

        // insert ... on conflict do update (upsert by target)
        const onConflictDoUpdate = ({ target, set }: { target: Col; set: Row }) => {
          if (done) return Promise.resolve(undefined); done = true;
          const clash = conflictRow(table, target, row);
          if (clash) {
            Object.assign(clash, set);
            if (table === 'wallets') enforceBalanceInvariants(clash);
          } else {
            enforceWalletRef(table, row); if (table === 'wallets') enforceBalanceInvariants(row);
            store[table].push(row);
          }
          return Promise.resolve(undefined);
        };

        return {
          onConflictDoNothing,
          onConflictDoUpdate,
          // `insert(...).values(...).returning(...)` with no conflict clause (the
          // gate's hold insert): persist and project the inserted row.
          returning(proj?: Record<string, Col>) {
            const row = plainInsert();
            return Promise.resolve([project(proj, { [table]: row } as Ctx, row)]);
          },
          // bare `await insert.values(...)` (e.g. the debt adjustment row)
          then(res: (v: unknown) => void, rej?: (e: unknown) => void) {
            try { plainInsert(); res(undefined); } catch (e) { rej?.(e); }
          },
        };
      },
    };
  }

  // ── delete builder ────────────────────────────────────────────────────────────
  // `delete(tbl).where(p)[.returning(proj)]` — removes matching rows. Used to release
  // a hold at settle (consume), reclaim expired holds (backfill), and releaseHold.
  function makeDelete(tbl: { __table: TableKey }) {
    const table = tbl.__table;
    return {
      where(p: Pred) {
        const remove = (): Row[] => {
          const removed: Row[] = [];
          const kept: Row[] = [];
          for (const r of store[table]) {
            if (evalPred(p, { [table]: r } as Ctx)) removed.push(r);
            else kept.push(r);
          }
          // Mutate in place so external references to store[table] stay valid.
          store[table].length = 0;
          store[table].push(...kept);
          return removed;
        };
        let done = false;
        const exec = (): Row[] => { if (done) return []; done = true; return remove(); };
        return {
          returning(proj?: Record<string, Col>) {
            const rows = exec();
            return Promise.resolve(rows.map((r) => project(proj, { [table]: r } as Ctx, r)));
          },
          then(res: (v: unknown) => void, rej?: (e: unknown) => void) {
            try { exec(); res(undefined); } catch (e) { rej?.(e); }
          },
        };
      },
    };
  }

  // ── update builder ────────────────────────────────────────────────────────────
  function makeUpdate(tbl: { __table: TableKey }) {
    const table = tbl.__table;
    return {
      set(v: Row) {
        return {
          where(p: Pred) {
            const matched: Row[] = [];
            for (const r of store[table]) {
              if (evalPred(p, { [table]: r } as Ctx)) {
                // Resolve any SQL-expression set values (e.g. debtCents + shortfall)
                // against this row before applying.
                const resolved: Row = {};
                for (const [k, val] of Object.entries(v)) {
                  resolved[k] = isSqlExpr(val) ? evalSqlExpr(val, r) : val;
                }
                Object.assign(r, resolved);
                if (table === 'wallets') enforceBalanceInvariants(r);
                matched.push(r);
              }
            }
            const result = matched;
            return {
              then: (resolve: (v: unknown) => unknown) => Promise.resolve(undefined).then(resolve),
              returning(_proj?: Record<string, Col>) {
                return Promise.resolve(result);
              },
            };
          },
        };
      },
    };
  }

  const db = {
    select: (proj?: Record<string, Col>) => makeSelect(proj),
    insert: (tbl: { __table: TableKey }) => makeInsert(tbl),
    update: (tbl: { __table: TableKey }) => makeUpdate(tbl),
    delete: (tbl: { __table: TableKey }) => makeDelete(tbl),
    transaction: async (cb: (tx: unknown) => Promise<unknown>) => cb(db),
  };

  const isBillingEnabled = vi.fn(() => true);
  const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };

  return {
    store, db, isBillingEnabled, logger,
    schema: { wallets, creditLedger, creditHolds, users, aiUsageLogs, subscriptions, agentIdentities },
    ops: { eq, lt, gt, gte, inArray, notInArray, isNull, and, or, sql: sqlTag },
  };
});

vi.mock('@pagespace/db/db', () => ({ db: H.db }));
vi.mock('@pagespace/db/schema/credits', () => ({ creditLedger: H.schema.creditLedger, creditHolds: H.schema.creditHolds }));
vi.mock('@pagespace/db/schema/wallets', () => {
  const w = H.schema.wallets;
  const personalRootWalletOf = (userId: string) =>
    H.ops.and(H.ops.eq(w.userId, userId), H.ops.eq(w.ownerType, 'user'), H.ops.isNull(w.subjectType), H.ops.isNull(w.parentWalletId));
  const where = H.ops.sql();
  return {
    wallets: w,
    personalRootWalletOf,
    PERSONAL_ROOT_WALLET_ARBITER: { target: w.userId, where },
    PERSONAL_ROOT_WALLET_UPSERT_TARGET: { target: w.userId, targetWhere: where },
  };
});
vi.mock('@pagespace/db/schema/auth', () => ({ users: H.schema.users }));
vi.mock('@pagespace/db/schema/agent-identities', () => ({ agentIdentities: H.schema.agentIdentities }));
vi.mock('@pagespace/db/schema/subscriptions', () => ({ subscriptions: H.schema.subscriptions }));
vi.mock('@pagespace/db/schema/monitoring', () => ({ aiUsageLogs: H.schema.aiUsageLogs }));
vi.mock('@pagespace/db/operators', () => H.ops);
vi.mock('../../deployment-mode', () => ({ isBillingEnabled: H.isBillingEnabled }));
vi.mock('../../logging/logger-config', () => ({ loggers: { api: H.logger, ai: H.logger } }));
// The live balance broadcast is fire-and-forget I/O (signed POST to the realtime
// server); stub it so this end-to-end money-path test stays hermetic. Its own suite
// (credit-emit.test.ts) covers the broadcast.
vi.mock('../credit-emit', () => ({ emitCreditsUpdated: vi.fn().mockResolvedValue(undefined) }));

import { applyStripeFunding } from '../credit-funding';
import { canConsumeAI } from '../credit-gate';
import { PERSONAL_SPEND } from '../spend-target';
import { consumeCredits } from '../credit-consume';
import { backfillCredits } from '../credit-backfill';
import { reconcileOpenRouterCosts, type GenerationFetcher } from '../cost-reconcile';
import { reconcileMissedGrants } from '../missed-grant-reconcile';
import {
  MARKUP_BPS,
  MACHINE_MARKUP_BPS,
} from '../credit-pricing';
import { tierAllowanceCents, allowanceCentsForPaidCents } from '../money-model';

// The allowances the flow grants when no invoice sizes them (MON-2 derivation
// from the list price at the included ratio).
const TIER_MONTHLY_ALLOWANCE_CENTS = {
  free: tierAllowanceCents('free'),
  pro: tierAllowanceCents('pro'),
  business: tierAllowanceCents('business'),
} as const;

// ── test helpers over the shared store ──────────────────────────────────────────
const store = H.store;

function reset() {
  store.wallets.length = 0;
  store.creditLedger.length = 0;
  store.creditHolds.length = 0;
  store.users.length = 0;
  store.aiUsageLogs.length = 0;
  store.subscriptions.length = 0;
  store.agentIdentities.length = 0;
}

function seedUser(id: string, customer: string, tier: string) {
  store.users.push({ id, stripeCustomerId: customer, subscriptionTier: tier, accountType: 'human' });
}

/** A Stripe-backed subscription in a renewal-capable status — makes invoice.paid (not the gate) authoritative for this user's period roll. */
function seedLiveSubscription(userId: string, status = 'active', gifted = false) {
  store.subscriptions.push({ id: `sub_${userId}`, userId, status, gifted });
}

/** The personal root's id: what a gated call's settle names (WAL-5); a settle naming no wallet charges nothing. */
function rootWalletId(userId: string): string | undefined {
  return (store.wallets.find((r) => r.userId === userId && r.subjectType == null && r.parentWalletId == null) as { id: string } | undefined)?.id;
}

function balanceOf(userId: string) {
  return store.wallets.find((r) => r.userId === userId && r.subjectType == null && r.parentWalletId == null) as
    | { monthlyRemainingCents: number; topupRemainingCents: number; pendingMillicents: number; debtCents: number; monthlyPeriodStart: Date | null; monthlyPeriodEnd: Date | null }
    | undefined;
}

/** A personal root wallet that exists but holds nothing and has no period stamped. */
function expectBareWallet(userId: string) {
  expect(balanceOf(userId)).toMatchObject({
    monthlyRemainingCents: 0, monthlyAllowanceCents: 0, topupRemainingCents: 0,
    pendingMillicents: 0, debtCents: 0, monthlyPeriodStart: null, monthlyPeriodEnd: null,
  });
}

function ledgerOf(userId: string) {
  return store.creditLedger.filter((r) => r.userId === userId);
}

/** Whole cents a single call costs given a starting carry, mirroring credit-core. */
function chargeMc(costDollars: number): number {
  return Math.round(costDollars * (MARKUP_BPS / 10000) * 100_000);
}

// A Pro renewal at list price unless `amountPaid` says otherwise: the grant is sized
// from what the invoice PAID (MON-2), so every fixture states it. billing_reason
// defaults to subscription_cycle — an ordinary renewal, the only kind of invoice
// this helper is meant to represent (the SECURITY tests build their own literals
// for every other billing_reason).
// A real subscription parent, present by default — every fixture built with this
// helper represents an ordinary renewal; the SECURITY tests build their own
// literals for a manual/parentless invoice (parent simply absent).
const REAL_SUBSCRIPTION_PARENT = { subscription_details: { subscription: 'sub_test_1' } };

// A-11: what an invoice must pay for the ratio to grant a round figure the flow
// arithmetic below is written in.
const PAID_FOR_500_GRANT = 500; // 500 × 100% = 500
const PAID_FOR_1500_GRANT = 1500; // 1500 × 100% = 1500

const invoicePaid = (id: string, customer: string, periodStart: number, periodEnd: number, amountPaid = 1500) => ({
  id: `evt_${id}`,
  type: 'invoice.paid',
  data: {
    object: {
      id,
      customer,
      amount_paid: amountPaid,
      billing_reason: 'subscription_cycle',
      parent: REAL_SUBSCRIPTION_PARENT,
      period_start: periodStart,
      period_end: periodEnd,
    },
  },
});

const creditPackCheckout = (id: string, customer: string, packCents: number) => ({
  id: `evt_${id}`,
  type: 'checkout.session.completed',
  data: { object: { id, customer, mode: 'payment', payment_status: 'paid', amount_total: packCents, metadata: { kind: 'credit_pack', packCents: String(packCents) } } },
});

// Relative to "now" so the funded window is ALWAYS active during the test. A
// hardcoded past window would expire and let the gate-driven reset refill the
// bucket mid-test, making the drawdown→out_of_credits assertions time-dependent.
const PERIOD_START = Math.floor(Date.now() / 1000);
const PERIOD_END = PERIOD_START + 30 * 24 * 60 * 60; // 30 days ahead

beforeEach(() => {
  reset();
  vi.clearAllMocks();
  H.isBillingEnabled.mockReturnValue(true);
});

// MON-2: the full webhook → funding → balance path applies A-11's ratio to what
// the invoice paid; the pure ratio math is covered in money-model.test.ts.
describe('credits flow — grants sized from the invoice paid', () => {
  it('MON-2 the ledger row records paidCents and the grant is amount_paid × the default ratio', async () => {
    seedUser('u1', 'cus_1', 'pro');
    await applyStripeFunding(invoicePaid('in_full', 'cus_1', PERIOD_START, PERIOD_END, 1500), { tier: 'pro' });

    const grant = ledgerOf('u1').find((r) => r.entryType === 'monthly_grant' && r.stripeRef === 'in_full')!;
    expect(grant.paidCents).toBe(1500);
    expect(grant.amountCents).toBe(allowanceCentsForPaidCents(1500, 'pro'));
    expect(grant.amountCents).toBe(1500);
    expect(balanceOf('u1')!.monthlyRemainingCents).toBe(1500);
  });

  it('MON-2 a 50%-off invoice grants half', async () => {
    seedUser('u1', 'cus_1', 'pro');
    await applyStripeFunding(invoicePaid('in_half', 'cus_1', PERIOD_START, PERIOD_END, 750), { tier: 'pro' });

    expect(balanceOf('u1')!.monthlyRemainingCents).toBe(allowanceCentsForPaidCents(1500, 'pro') / 2);
    expect(ledgerOf('u1').find((r) => r.stripeRef === 'in_half')!.paidCents).toBe(750);
  });

  it('MON-2 a zero-amount invoice grants nothing: no grant row, no balance row', async () => {
    seedUser('u1', 'cus_1', 'pro');
    await applyStripeFunding(invoicePaid('in_zero', 'cus_1', PERIOD_START, PERIOD_END, 0), { tier: 'pro' });

    expect(ledgerOf('u1')).toHaveLength(0);
    expect(balanceOf('u1')).toBeUndefined();
  });

  it('MON-2 replaying the same invoice (stripeRef dedupe) grants once', async () => {
    seedUser('u1', 'cus_1', 'pro');
    const evt = invoicePaid('in_replay', 'cus_1', PERIOD_START, PERIOD_END, 1500);
    await applyStripeFunding(evt, { tier: 'pro' });
    await applyStripeFunding(evt, { tier: 'pro' });

    expect(balanceOf('u1')!.monthlyRemainingCents).toBe(1500);
    expect(ledgerOf('u1').filter((r) => r.entryType === 'monthly_grant')).toHaveLength(1);
  });

  // D-OW-16: grants we deliberately fund, read from the real subscriptions row and the invoice.
  const withReason = (evt: ReturnType<typeof invoicePaid>, subtotal: number, billingReason: string) => ({
    ...evt,
    data: { object: { ...evt.data.object, subtotal, billing_reason: billingReason } },
  });

  it('MON-2 (a) a gifted subscription (subscriptions.gifted) grants list × the default ratio from a $0 invoice, paidCents 0', async () => {
    seedUser('u1', 'cus_1', 'pro');
    seedLiveSubscription('u1', 'active', true);
    await applyStripeFunding(withReason(invoicePaid('in_gift', 'cus_1', PERIOD_START, PERIOD_END, 0), 1500, 'subscription_cycle'), { tier: 'pro' });

    expect(balanceOf('u1')!.monthlyRemainingCents).toBe(1500);
    expect(ledgerOf('u1').find((r) => r.stripeRef === 'in_gift')).toMatchObject({ entryType: 'monthly_grant', amountCents: 1500, paidCents: 0 });
  });

  it('D-OW-30 a $0 subscription_create invoice (subtotal 0) on a non-gifted subscription grants nothing: no trial is funded', async () => {
    seedUser('u1', 'cus_1', 'pro');
    seedLiveSubscription('u1', 'active');
    await applyStripeFunding(withReason(invoicePaid('in_zero_create', 'cus_1', PERIOD_START, PERIOD_END, 0), 0, 'subscription_create'), { tier: 'pro' });

    expect(ledgerOf('u1')).toHaveLength(0);
    expect(balanceOf('u1')).toBeUndefined();
  });

  it('MON-2 (d) a 100% coupon on a non-gifted subscription grants nothing', async () => {
    seedUser('u1', 'cus_1', 'pro');
    seedLiveSubscription('u1', 'active');
    await applyStripeFunding(withReason(invoicePaid('in_coupon', 'cus_1', PERIOD_START, PERIOD_END, 0), 1500, 'subscription_create'), { tier: 'pro' });

    expect(ledgerOf('u1')).toHaveLength(0);
    expect(balanceOf('u1')).toBeUndefined();
  });

  it.each(['free', 'pro', 'business'])('MON-2 (partial) missing invoice identity cannot create credits or a repair candidate from a %s cache', async (cachedTier) => {
    seedUser('u1', 'cus_1', cachedTier);
    const evt = invoicePaid('in_unverified', 'cus_1', PERIOD_START, PERIOD_END, 1500);
    await applyStripeFunding(evt);
    await applyStripeFunding(evt);
    seedPricedSubscription('u1', 'price_pro');
    await reconcileMissedGrants({ priceTier: PRICE_TIER });
    expect(ledgerOf('u1')).toEqual([]);
    expect(balanceOf('u1')).toBeUndefined();
  });
});

describe('SECURITY (Codex P1): grants only fire for real subscription invoices, and gifted detection is race-free against subscription webhook ordering', () => {
  it('a manual invoice on an existing paid Business subscriber does not mint credit from amount_paid — reproduces the exact live-path defect (routeInvoice classifies a parentless invoice as account_plan; the webhook still called applyStripeFunding on it)', async () => {
    seedUser('u1', 'cus_1', 'business');
    seedLiveSubscription('u1', 'active');
    const manualInvoice = {
      id: 'evt_manual',
      type: 'invoice.paid',
      data: { object: { id: 'in_manual', customer: 'cus_1', amount_paid: 100_000, billing_reason: 'manual' } },
    };

    await applyStripeFunding(manualInvoice, { tier: 'pro' });

    expect(ledgerOf('u1')).toHaveLength(0);
    expect(balanceOf('u1')).toBeUndefined();
  });

  it('a gifted subscription grants correctly even when invoice.paid arrives BEFORE the local subscriptions row exists — reproduces the exact webhook-ordering race Codex named (isGiftedSubscriber cannot see a row that has not been written yet)', async () => {
    seedUser('u1', 'cus_1', 'pro');
    // Deliberately NO seedLiveSubscription('u1', ...) call: the local subscriptions
    // row for this gift does not exist yet, exactly as when invoice.paid outraces
    // customer.subscription.created. The admin gift route stamps the subscription's
    // OWN metadata with type: 'gift_subscription', which Stripe snapshots onto the
    // invoice at finalization — readable from THIS SAME event, with no DB round trip.
    const giftInvoice = {
      id: 'evt_gift',
      type: 'invoice.paid',
      data: {
        object: {
          id: 'in_gift',
          customer: 'cus_1',
          amount_paid: 0,
          subtotal: 1500,
          billing_reason: 'subscription_create',
          parent: { subscription_details: { subscription: 'sub_gift_1', metadata: { type: 'gift_subscription' } } },
        },
      },
    };

    await applyStripeFunding(giftInvoice, { tier: 'pro' });

    expect(balanceOf('u1')!.monthlyRemainingCents).toBe(allowanceCentsForPaidCents(1500, 'pro'));
    expect(ledgerOf('u1').find((r) => r.stripeRef === 'in_gift')).toMatchObject({ entryType: 'monthly_grant', paidCents: 0 });
  });

  it('CORRECTION (Codex P1, "Allow paid subscription-update invoices to grant credits"): a paid mid-cycle upgrade (subscription_update, proration_behavior always_invoice) grants proportional credits through the real webhook path', async () => {
    seedUser('u1', 'cus_1', 'business');
    seedLiveSubscription('u1', 'active');
    const upgradeInvoice = {
      id: 'evt_upgrade',
      type: 'invoice.paid',
      data: {
        object: { id: 'in_upgrade', customer: 'cus_1', amount_paid: 2000, billing_reason: 'subscription_update', parent: REAL_SUBSCRIPTION_PARENT },
      },
    };

    await applyStripeFunding(upgradeInvoice, { tier: 'pro' });

    const grant = ledgerOf('u1').find((r) => r.stripeRef === 'in_upgrade')!;
    expect(grant).toMatchObject({ entryType: 'monthly_grant', paidCents: 2000 });
    expect(grant.amountCents).toBeGreaterThan(0);
    expect(balanceOf('u1')!.monthlyRemainingCents).toBe(grant.amountCents);
  });
});

// Entitlement follows configured price identity; paidCents only sizes the grant.
const PRICE_TIER = (priceId: string) =>
  priceId === 'price_pro' ? 'pro' as const
    : priceId === 'price_business' ? 'business' as const
      : 'free' as const;

function seedPricedSubscription(userId: string, stripePriceId: string, status = 'active') {
  store.subscriptions.push({ id: `sub_${userId}_${stripePriceId}`, userId, status, gifted: false, stripePriceId });
}

/** A missed_grant row inserted directly, with an explicit id so keyset order is controlled. */
function seedMissedGrantRow(id: string, userId: string, paidCents = 1500) {
  store.creditLedger.push({
    id, userId, entryType: 'missed_grant', bucket: 'monthly', amountCents: 0, paidCents,
    stripeRef: `in_${id}`, consumeStatus: 'applied', appliedCents: null, chargeMillicents: null,
    aiUsageLogId: null, realCostCents: null, markupBps: 15000, reconcileGenerationKey: null, createdAt: new Date(),
  });
}

/** Existing ledger evidence from before strict funding; runtime no longer creates these rows. */
function seedHistoricalMissedInvoice(userId: string, invoiceId: string) {
  const walletId = `w_historical_${userId}`;
  store.wallets.push({
    id: walletId, ownerType: 'user', userId, orgId: null, subjectType: null, subjectId: null, parentWalletId: null,
    monthlyRemainingCents: 0, monthlyAllowanceCents: 0, topupRemainingCents: 0, pendingMillicents: 0,
    debtCents: 0, monthlyPeriodStart: null, monthlyPeriodEnd: null, updatedAt: new Date(),
  });
  seedMissedGrantRow(invoiceId, userId);
  const row = store.creditLedger.find((entry) => entry.id === invoiceId)!;
  row.stripeRef = invoiceId;
  row.walletId = walletId;
}

describe('credits flow — missed-grant reconcile (MON-2)', () => {
  it('MON-2 missed grant: re-resolves the tier from the LIVE subscription and grants amount_paid × ratio once the tier repaired', async () => {
    seedUser('u1', 'cus_1', 'free'); // at funding time: stale stored tier, invoice grants nothing
    seedHistoricalMissedInvoice('u1', 'in_missed');
    expect(ledgerOf('u1').filter((r) => r.entryType === 'missed_grant')).toHaveLength(1);
    // A missed grant ensures the payer's wallet (WAL-5: its ledger row names it) but funds nothing.
    expectBareWallet('u1');

    // The tier gets repaired: the subscription row now says Pro.
    seedPricedSubscription('u1', 'price_pro');

    const result = await reconcileMissedGrants({ priceTier: PRICE_TIER });

    expect(result).toEqual({ reconciled: 1, stillMissing: 0, indeterminate: 0, indeterminateLedgerIds: [], failed: 0 });
    // The row is now a real monthly_grant — no missed_grant rows remain.
    expect(ledgerOf('u1').filter((r) => r.entryType === 'missed_grant')).toHaveLength(0);
    const grant = ledgerOf('u1').find((r) => r.entryType === 'monthly_grant' && r.stripeRef === 'in_missed')!;
    expect(grant.amountCents).toBe(allowanceCentsForPaidCents(1500, 'pro'));
    expect(grant.paidCents).toBe(1500); // unchanged — what was actually paid
    expect(balanceOf('u1')!.monthlyRemainingCents).toBe(allowanceCentsForPaidCents(1500, 'pro'));
  });

  it('MON-2 missed grant: a row whose tier is STILL free is left untouched (not dropped, not double-counted)', async () => {
    seedUser('u1', 'cus_1', 'free');
    seedHistoricalMissedInvoice('u1', 'in_missed');

    const result = await reconcileMissedGrants({ priceTier: PRICE_TIER });

    expect(result).toEqual({ reconciled: 0, stillMissing: 1, indeterminate: 0, indeterminateLedgerIds: [], failed: 0 });
    expect(ledgerOf('u1').filter((r) => r.entryType === 'missed_grant')).toHaveLength(1);
    // A missed grant ensures the payer's wallet (WAL-5: its ledger row names it) but funds nothing.
    expectBareWallet('u1');
  });

  it('MON-2 missed grant: rolls over onto whatever balance already exists (netted with debt, same arithmetic as a normal renewal)', async () => {
    seedUser('u1', 'cus_1', 'pro');
    // A normal grant lands first, leaving a carried balance and some debt.
    await applyStripeFunding(invoicePaid('in_normal', 'cus_1', PERIOD_START, PERIOD_END, 1500), { tier: 'pro' });
    store.wallets.find((r) => r.userId === 'u1')!.debtCents = 100;

    // Then a SEPARATE missed invoice (different tier resolution failure) lands.
    seedUser('u2', 'cus_2', 'free');
    seedHistoricalMissedInvoice('u2', 'in_missed2');
    seedPricedSubscription('u2', 'price_pro');

    const before = balanceOf('u1')!.monthlyRemainingCents;
    const result = await reconcileMissedGrants({ priceTier: PRICE_TIER });

    expect(result.reconciled).toBe(1);
    // u1's normal grant is untouched — reconcile only acts on missed_grant rows.
    expect(balanceOf('u1')!.monthlyRemainingCents).toBe(before);
    expect(balanceOf('u2')!.monthlyRemainingCents).toBe(allowanceCentsForPaidCents(1500, 'pro'));
  });

  it('MON-2 missed grant: running the sweep twice reconciles once — the row conversion is itself the dedupe', async () => {
    seedUser('u1', 'cus_1', 'free');
    seedHistoricalMissedInvoice('u1', 'in_missed');
    seedPricedSubscription('u1', 'price_pro');

    await reconcileMissedGrants({ priceTier: PRICE_TIER });
    const balanceAfterFirst = balanceOf('u1')!.monthlyRemainingCents;
    const result = await reconcileMissedGrants({ priceTier: PRICE_TIER }); // nothing left to sweep

    expect(result).toEqual({ reconciled: 0, stillMissing: 0, indeterminate: 0, indeterminateLedgerIds: [], failed: 0 });
    expect(balanceOf('u1')!.monthlyRemainingCents).toBe(balanceAfterFirst);
    expect(ledgerOf('u1').filter((r) => r.entryType === 'monthly_grant')).toHaveLength(1);
  });

  it('billing disabled (tenant/onprem): the missed-grant sweep is a no-op and leaves missed_grant rows untouched', async () => {
    seedUser('u1', 'cus_1', 'free');
    seedHistoricalMissedInvoice('u1', 'in_missed');
    H.isBillingEnabled.mockReturnValue(false);

    const result = await reconcileMissedGrants({ priceTier: PRICE_TIER });

    expect(result).toEqual({ reconciled: 0, stillMissing: 0, indeterminate: 0, indeterminateLedgerIds: [], failed: 0 });
    expect(ledgerOf('u1').filter((r) => r.entryType === 'missed_grant')).toHaveLength(1);
    H.isBillingEnabled.mockReturnValue(true);
  });
});

describe('credits flow — missed-grant reconcile review fixes (#2645 threads)', () => {
  it('MON-2 missed grant: the tier is derived from the subscriptions rows, NOT the stale users.subscriptionTier cache', async () => {
    seedUser('u1', 'cus_1', 'free'); // the cache is stale — exactly the case this reconciler exists for
    seedHistoricalMissedInvoice('u1', 'in_missed');
    seedPricedSubscription('u1', 'price_pro'); // the source of truth says Pro; the cache never caught up

    const result = await reconcileMissedGrants({ priceTier: PRICE_TIER });

    expect(result).toEqual({ reconciled: 1, stillMissing: 0, indeterminate: 0, indeterminateLedgerIds: [], failed: 0 });
    expect(store.users.find((r) => r.id === 'u1')!.subscriptionTier).toBe('free'); // cache untouched, not consulted
    expect(ledgerOf('u1').find((r) => r.stripeRef === 'in_missed')).toMatchObject({
      entryType: 'monthly_grant',
      amountCents: allowanceCentsForPaidCents(1500, 'pro'),
    });
    expect(balanceOf('u1')!.monthlyRemainingCents).toBe(allowanceCentsForPaidCents(1500, 'pro'));
  });

  it('MON-2 missed grant: a cache that says pro does NOT grant when no subscription row entitles the user', async () => {
    seedUser('u1', 'cus_1', 'free');
    seedHistoricalMissedInvoice('u1', 'in_missed');
    store.users.find((r) => r.id === 'u1')!.subscriptionTier = 'pro';
    seedPricedSubscription('u1', 'price_pro', 'canceled');

    const result = await reconcileMissedGrants({ priceTier: PRICE_TIER });

    expect(result).toEqual({ reconciled: 0, stillMissing: 1, indeterminate: 0, indeterminateLedgerIds: [], failed: 0 });
    expect(ledgerOf('u1').filter((r) => r.entryType === 'missed_grant')).toHaveLength(1);
    // A missed grant ensures the payer's wallet (WAL-5: its ledger row names it) but funds nothing.
    expectBareWallet('u1');
  });

  it('MON-2 missed grant: an indeterminate derivation (entitled row on an unmapped price, amount not a legacy price) is left for a human — counted as indeterminate and warned, never granted from a lower bound', async () => {
    seedUser('u1', 'cus_1', 'free');
    seedPricedSubscription('u1', 'price_pro');
    seedPricedSubscription('u1', 'price_legacy_unmapped');
    seedMissedGrantRow('led_indet', 'u1', 1234); // e.g. a discounted/taxed total — matches no legacy amount

    const result = await reconcileMissedGrants({ priceTier: PRICE_TIER });

    expect(result).toEqual({ reconciled: 0, stillMissing: 0, indeterminate: 1, indeterminateLedgerIds: ['led_indet'], failed: 0 });
    expect(store.creditLedger.find((r) => r.id === 'led_indet')!.entryType).toBe('missed_grant');
    expect(balanceOf('u1')).toBeUndefined();
    expect(H.logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('indeterminate'),
      expect.objectContaining({ ledgerId: 'led_indet', userId: 'u1' }),
    );
  });

  it('MON-2 missed grant: the invoice amount never classifies a subscription it may not describe — a canceled mapped Pro row plus an unmapped active row at a full-price 1500 stays indeterminate', async () => {
    seedUser('u1', 'cus_1', 'free');
    seedPricedSubscription('u1', 'price_pro', 'canceled'); // the plan the missed invoice was actually for
    seedPricedSubscription('u1', 'price_unmapped_other'); // a different, still-active subscription
    seedMissedGrantRow('led_other', 'u1', 1500); // matching a plan amount must not establish identity

    const result = await reconcileMissedGrants({ priceTier: PRICE_TIER });

    expect(result).toMatchObject({ reconciled: 0, indeterminate: 1 });
    expect(store.creditLedger.find((r) => r.id === 'led_other')!.entryType).toBe('missed_grant');
    expect(balanceOf('u1')).toBeUndefined();
  });

  it('MON-2 missed grant: an unmapped price remains indeterminate even when paidCents matches a retired plan', async () => {
    seedUser('u1', 'cus_1', 'free');
    seedPricedSubscription('u1', 'price_legacy_pro_2999');
    seedMissedGrantRow('led_legacy', 'u1', 2999);

    const result = await reconcileMissedGrants({ priceTier: PRICE_TIER });

    expect(result).toEqual({ reconciled: 0, stillMissing: 0, indeterminate: 1, indeterminateLedgerIds: ['led_legacy'], failed: 0 });
    expect(store.creditLedger.find((r) => r.id === 'led_legacy')).toMatchObject({
      entryType: 'missed_grant',
      amountCents: 0,
    });
    expect(balanceOf('u1')).toBeUndefined();
  });

  it('MON-2 bounded sweep: 250 unresolved rows ahead of a repairable one cannot starve it — it is granted within a bounded number of runs', async () => {
    for (let i = 0; i < 250; i++) {
      const userId = `stuck_${String(i).padStart(3, '0')}`;
      seedUser(userId, `cus_${userId}`, 'free');
      seedMissedGrantRow(`led_a${String(i).padStart(3, '0')}`, userId); // no subscription → stays missing
    }
    seedUser('payer', 'cus_payer', 'pro'); // cache AND subscription agree: only the sweep order is under test
    seedPricedSubscription('payer', 'price_pro');
    seedMissedGrantRow('led_z_payer', 'payer'); // sorts AFTER every unresolved row

    const MAX_RUNS = 3;
    let runs = 0;
    while (runs < MAX_RUNS && !balanceOf('payer')) {
      await reconcileMissedGrants({ priceTier: PRICE_TIER });
      runs++;
    }

    expect(balanceOf('payer')?.monthlyRemainingCents).toBe(allowanceCentsForPaidCents(1500, 'pro'));
    expect(store.creditLedger.find((r) => r.id === 'led_z_payer')!.entryType).toBe('monthly_grant');
    // The unresolved rows are still there for a later sweep — not dropped.
    expect(store.creditLedger.filter((r) => r.entryType === 'missed_grant')).toHaveLength(250);
  });

  it('MON-2 per-row failure: a row whose grant transaction throws is COUNTED as failed (not swallowed), stays missing, and the other rows still reconcile', async () => {
    // Cache and subscriptions agree on pro: only the failure accounting is under test.
    seedUser('u1', 'cus_1', 'pro');
    seedUser('u2', 'cus_2', 'pro');
    seedPricedSubscription('u1', 'price_pro');
    seedPricedSubscription('u2', 'price_pro');
    seedMissedGrantRow('led_m1', 'u1');
    seedMissedGrantRow('led_m2', 'u2');

    const spy = vi.spyOn(H.db, 'transaction').mockRejectedValueOnce(new Error('deadlock detected'));
    try {
      const result = await reconcileMissedGrants({ priceTier: PRICE_TIER });

      expect(result).toEqual({ reconciled: 1, stillMissing: 0, indeterminate: 0, indeterminateLedgerIds: [], failed: 1 });
      expect(store.creditLedger.find((r) => r.id === 'led_m1')!.entryType).toBe('missed_grant');
      expect(balanceOf('u1')).toBeUndefined();
      expect(balanceOf('u2')!.monthlyRemainingCents).toBe(allowanceCentsForPaidCents(1500, 'pro'));
      // Logged loudly with the row id, not at debug.
      expect(H.logger.error).toHaveBeenCalledWith(
        expect.stringContaining('missed-grant reconcile'),
        expect.anything(),
        expect.objectContaining({ ledgerId: 'led_m1' }),
      );
    } finally {
      spy.mockRestore();
    }
  });

  it('MON-2 page failure: a failed subscription lookup counts every row on that page as failed and leaves them all missing', async () => {
    seedUser('u1', 'cus_1', 'pro');
    seedPricedSubscription('u1', 'price_pro');
    seedMissedGrantRow('led_m1', 'u1');
    seedMissedGrantRow('led_m2', 'u1');

    const realSelect = H.db.select;
    let calls = 0;
    const spy = vi.spyOn(H.db, 'select').mockImplementation((proj) => {
      calls++;
      // Call 1 is the ledger page; call 2 is that page's subscriptions lookup.
      if (calls === 2) throw new Error('connection terminated');
      return realSelect(proj);
    });
    try {
      const result = await reconcileMissedGrants({ priceTier: PRICE_TIER });

      expect(result).toEqual({ reconciled: 0, stillMissing: 0, indeterminate: 0, indeterminateLedgerIds: [], failed: 2 });
      expect(store.creditLedger.filter((r) => r.entryType === 'missed_grant')).toHaveLength(2);
      expect(balanceOf('u1')).toBeUndefined();
      expect(H.logger.error).toHaveBeenCalledWith(
        expect.stringContaining('subscription lookup failed'),
        expect.anything(),
        expect.objectContaining({ rows: 2 }),
      );
    } finally {
      spy.mockRestore();
    }
  });
});

describe('credits flow — happy path (fund → gate → consume → top-up → drained)', () => {
  it('funds $5/mo, draws monthly-first, accepts a top-up, then blocks at out_of_credits', async () => {
    seedUser('u1', 'cus_1', 'pro'); // an $5 promo-priced Pro invoice → 500¢ (100% of what it paid)

    // ── FUND: invoice.paid grants the ratio of what the invoice paid and sets the period ──
    expect(allowanceCentsForPaidCents(PAID_FOR_500_GRANT, 'pro')).toBe(500);
    await applyStripeFunding(invoicePaid('in_1', 'cus_1', PERIOD_START, PERIOD_END, PAID_FOR_500_GRANT), { tier: 'pro' });
    expect(balanceOf('u1')!.monthlyRemainingCents).toBe(500);
    expect(balanceOf('u1')!.topupRemainingCents).toBe(0);
    const grants = ledgerOf('u1').filter((r) => r.entryType === 'monthly_grant');
    expect(grants).toHaveLength(1);
    expect(grants[0]).toMatchObject({ stripeRef: 'in_1', amountCents: 500, consumeStatus: 'applied' });

    // Each "call" below is the real lifecycle: the gate reserves a hold (25¢ est)
    // and the matching consume releases it via the threaded holdId — so holds never
    // accumulate and spendable returns to balance−0 between calls.

    // ── CALL 1: $2 real cost, monthly-first (500 spendable, reserve passes) ──────
    let g = await canConsumeAI('u1', 'free', { spend: PERSONAL_SPEND });
    expect(g).toMatchObject({ allowed: true, reason: 'ok' });
    expect(g.holdId).toBeTruthy();
    await consumeCredits({ aiUsageLogId: 'log_1', userId: 'u1', walletId: rootWalletId('u1'), costDollars: 2, holdId: g.holdId }); // 300¢
    expect(balanceOf('u1')!.monthlyRemainingCents).toBe(200);
    expect(store.creditHolds).toHaveLength(0); // hold released at settle

    // ── CALL 2: $1 real cost ────────────────────────────────────────────────────
    g = await canConsumeAI('u1', 'free', { spend: PERSONAL_SPEND });
    expect(g.allowed).toBe(true);
    await consumeCredits({ aiUsageLogId: 'log_2', userId: 'u1', walletId: rootWalletId('u1'), costDollars: 1, holdId: g.holdId }); // 150¢
    expect(balanceOf('u1')!.monthlyRemainingCents).toBe(50);

    // ── GATE with 50¢ left → DENIED: reserving the 25¢ estimate would leave only
    // 25¢ == the reserve floor. The reservation guard blocks before overshoot, so a
    // near-empty bucket can't fund a call. (Denied, so no hold is inserted.) ──────
    expect((await canConsumeAI('u1', 'free', { spend: PERSONAL_SPEND })).allowed).toBe(false);
    expect(store.creditHolds).toHaveLength(0);

    // ── TOP-UP: a $10 credit pack unblocks the user (spendable 50 + 1000) ────────
    await applyStripeFunding(creditPackCheckout('cs_1', 'cus_1', 1000));
    expect(balanceOf('u1')!.topupRemainingCents).toBe(1000);
    expect(ledgerOf('u1').filter((r) => r.entryType === 'topup_purchase')).toHaveLength(1);

    // ── CALL 3 across the bucket boundary: $0.50 spends the last 50¢ monthly + 25¢ top-up
    g = await canConsumeAI('u1', 'free', { spend: PERSONAL_SPEND });
    expect(g.allowed).toBe(true);
    await consumeCredits({ aiUsageLogId: 'log_3', userId: 'u1', walletId: rootWalletId('u1'), costDollars: 0.5, holdId: g.holdId }); // 75¢
    expect(balanceOf('u1')!.monthlyRemainingCents).toBe(0);
    expect(balanceOf('u1')!.topupRemainingCents).toBe(975);

    // ── CALL 4 (DRAIN): a $6.50 call empties the top-up bucket exactly ───────────
    g = await canConsumeAI('u1', 'free', { spend: PERSONAL_SPEND });
    expect(g.allowed).toBe(true);
    await consumeCredits({ aiUsageLogId: 'log_4', userId: 'u1', walletId: rootWalletId('u1'), costDollars: 6.5, holdId: g.holdId }); // 975¢
    expect(balanceOf('u1')!.monthlyRemainingCents).toBe(0);
    expect(balanceOf('u1')!.topupRemainingCents).toBe(0);

    // ── GATE: drained → out_of_credits ──────────────────────────────────────────
    expect((await canConsumeAI('u1', 'free', { spend: PERSONAL_SPEND })).allowed).toBe(false);

    // Ledger sanity: 4 usage rows, 1 grant, 1 purchase, no debt (every call covered).
    expect(ledgerOf('u1').filter((r) => r.entryType === 'usage')).toHaveLength(4);
    expect(ledgerOf('u1').filter((r) => r.entryType === 'adjustment')).toHaveLength(0);
    // All holds released — no reservation leaked across the whole sequence.
    expect(store.creditHolds).toHaveLength(0);
  });
});

describe('credits flow — negative balance (overage → debt → recover)', () => {
  it('overshoots into debt, blocks while net-negative, then a top-up pays the debt and unblocks', async () => {
    seedUser('u1', 'cus_1', 'pro'); // 1500¢ monthly granted
    await applyStripeFunding(invoicePaid('in_1', 'cus_1', PERIOD_START, PERIOD_END, PAID_FOR_1500_GRANT), { tier: 'pro' });
    expect(balanceOf('u1')!.monthlyRemainingCents).toBe(1500);

    // ── OVERSHOOT: gate allows (1500 spendable), but the call costs $12 -> 1800¢.
    // The 300¢ it can't cover becomes debt; the monthly bucket floors at 0. ─────────
    const g1 = await canConsumeAI('u1', 'pro', { spend: PERSONAL_SPEND });
    expect(g1.allowed).toBe(true);
    await consumeCredits({ aiUsageLogId: 'log_over', userId: 'u1', walletId: rootWalletId('u1'), costDollars: 12, holdId: g1.holdId });
    expect(balanceOf('u1')!.monthlyRemainingCents).toBe(0);
    expect(balanceOf('u1')!.topupRemainingCents).toBe(0);
    expect(balanceOf('u1')!.debtCents).toBe(300); // the uncovered overage, now owed
    // Both the live debt counter AND an incurrence adjustment row are recorded.
    const debtRows = ledgerOf('u1').filter((r) => r.entryType === 'adjustment');
    expect(debtRows).toHaveLength(1);
    expect(debtRows[0]).toMatchObject({ amountCents: -300, aiUsageLogId: 'log_over' });

    // ── BLOCKED: net = 0 − 300 = −300 < floor → out_of_credits (must get positive) ─
    expect((await canConsumeAI('u1', 'pro', { spend: PERSONAL_SPEND }))).toMatchObject({ allowed: false, reason: 'out_of_credits' });

    // ── RECOVER: a $25 pack pays the 300¢ debt FIRST, banking the 2200¢ remainder. ─
    await applyStripeFunding(creditPackCheckout('cs_1', 'cus_1', 2500));
    expect(balanceOf('u1')!.debtCents).toBe(0);
    expect(balanceOf('u1')!.topupRemainingCents).toBe(2200);

    // ── UNBLOCKED: net positive again. ──────────────────────────────────────────
    expect((await canConsumeAI('u1', 'pro', { spend: PERSONAL_SPEND })).allowed).toBe(true);
  });

  it('nets outstanding debt against carry at renewal — debt absorbed, monthly reduced accordingly', async () => {
    seedUser('u1', 'cus_1', 'pro');
    await applyStripeFunding(invoicePaid('in_1', 'cus_1', PERIOD_START, PERIOD_END, PAID_FOR_1500_GRANT), { tier: 'pro' });

    const g = await canConsumeAI('u1', 'pro', { spend: PERSONAL_SPEND });
    await consumeCredits({ aiUsageLogId: 'log_over', userId: 'u1', walletId: rootWalletId('u1'), costDollars: 12, holdId: g.holdId });
    expect(balanceOf('u1')!.debtCents).toBe(300);
    expect((await canConsumeAI('u1', 'pro', { spend: PERSONAL_SPEND })).allowed).toBe(false); // blocked while in the red

    // ── RENEWAL: debt netted against carry before allowance added. ──
    // monthly = 0, debt = 300; netCarried = 0 − 300 = −300; monthly = −300 + 1500 = 1200.
    await applyStripeFunding(invoicePaid('in_2', 'cus_1', PERIOD_START, PERIOD_END, PAID_FOR_1500_GRANT), { tier: 'pro' });
    expect(balanceOf('u1')!.monthlyRemainingCents).toBe(1200); // 1500 − 300 debt absorbed
    expect(balanceOf('u1')!.debtCents).toBe(0); // absorbed into monthly balance
    expect((await canConsumeAI('u1', 'pro', { spend: PERSONAL_SPEND })).allowed).toBe(true);
  });

  it('a partial top-up (smaller than the debt) reduces debt but stays blocked until net-positive', async () => {
    seedUser('u1', 'cus_1', 'pro');
    await applyStripeFunding(invoicePaid('in_1', 'cus_1', PERIOD_START, PERIOD_END, PAID_FOR_1500_GRANT), { tier: 'pro' });

    const g = await canConsumeAI('u1', 'pro', { spend: PERSONAL_SPEND });
    // $20 call -> 3000¢; covers 1500 monthly, leaves 1500¢ debt.
    await consumeCredits({ aiUsageLogId: 'log_big', userId: 'u1', walletId: rootWalletId('u1'), costDollars: 20, holdId: g.holdId });
    expect(balanceOf('u1')!.debtCents).toBe(1500);

    // A $5 pack (500¢) only chips the debt down to 1000; top-up stays 0; still blocked.
    await applyStripeFunding(creditPackCheckout('cs_partial', 'cus_1', 500));
    expect(balanceOf('u1')!.debtCents).toBe(1000);
    expect(balanceOf('u1')!.topupRemainingCents).toBe(0);
    expect((await canConsumeAI('u1', 'pro', { spend: PERSONAL_SPEND })).allowed).toBe(false);
  });

  it('ACCUMULATES debt across two in-flight overages (settle adds to existing debt, never overwrites)', async () => {
    seedUser('u1', 'cus_1', 'pro'); // 1500¢ monthly granted
    await applyStripeFunding(invoicePaid('in_1', 'cus_1', PERIOD_START, PERIOD_END, PAID_FOR_1500_GRANT), { tier: 'pro' });

    // Two calls go in-flight TOGETHER: both clear the gate (net 1500 − two 25¢
    // reservations still above the floor) before either settles. This is the only
    // path that drives a SECOND overage settle while debtCents is already > 0, which
    // is exactly what the additive `debtCents + shortfall` SQL increment exists to
    // handle — an overwrite would silently erase the first overage's debt.
    const g1 = await canConsumeAI('u1', 'pro', { spend: PERSONAL_SPEND });
    const g2 = await canConsumeAI('u1', 'pro', { spend: PERSONAL_SPEND });
    expect(g1.allowed).toBe(true);
    expect(g2.allowed).toBe(true);
    expect(store.creditHolds).toHaveLength(2); // both reservations live, nothing settled yet

    // ── SETTLE #1: $12 -> 1800¢. Spends the full 1500 monthly; 300¢ becomes debt. ──
    await consumeCredits({ aiUsageLogId: 'log_a', userId: 'u1', walletId: rootWalletId('u1'), costDollars: 12, holdId: g1.holdId });
    expect(balanceOf('u1')!.monthlyRemainingCents).toBe(0);
    expect(balanceOf('u1')!.debtCents).toBe(300);

    // ── SETTLE #2: $4 -> 600¢. Buckets already empty, so the WHOLE 600¢ is shortfall
    // and must ADD to the existing 300 -> 900. (If the write overwrote rather than
    // incremented, debt would read 600 here.) ───────────────────────────────────────
    await consumeCredits({ aiUsageLogId: 'log_b', userId: 'u1', walletId: rootWalletId('u1'), costDollars: 4, holdId: g2.holdId });
    expect(balanceOf('u1')!.debtCents).toBe(900); // 300 + 600, accumulated

    // Each overage left its own incurrence row; the two sum to the live debt counter.
    const debtRows = ledgerOf('u1').filter((r) => r.entryType === 'adjustment');
    expect(debtRows).toHaveLength(2);
    expect(debtRows.map((r) => r.amountCents).sort((a, b) => Number(a) - Number(b))).toEqual([-600, -300]);
    expect(store.creditHolds).toHaveLength(0); // both holds released at settle

    // Net = 0 − 900 < floor → blocked until paid down (or renewal nets debt below allowance).
    expect((await canConsumeAI('u1', 'pro', { spend: PERSONAL_SPEND })).allowed).toBe(false);
  });
});

describe('credits flow — idempotency', () => {
  it('consuming the same aiUsageLogId twice debits exactly once', async () => {
    seedUser('u1', 'cus_1', 'pro');
    await applyStripeFunding(invoicePaid('in_1', 'cus_1', PERIOD_START, PERIOD_END, PAID_FOR_500_GRANT), { tier: 'pro' }); // 500¢ granted

    await consumeCredits({ aiUsageLogId: 'log_dup', userId: 'u1', walletId: rootWalletId('u1'), costDollars: 1 }); // 150¢
    expect(balanceOf('u1')!.monthlyRemainingCents).toBe(350);

    // Redelivered/retried with the same usage id — the unique claim short-circuits.
    await consumeCredits({ aiUsageLogId: 'log_dup', userId: 'u1', walletId: rootWalletId('u1'), costDollars: 1 });
    expect(balanceOf('u1')!.monthlyRemainingCents).toBe(350);
    expect(ledgerOf('u1').filter((r) => r.entryType === 'usage' && r.aiUsageLogId === 'log_dup')).toHaveLength(1);
  });

  it('funding the same Stripe ref twice credits exactly once', async () => {
    seedUser('u1', 'cus_1', 'pro'); // 1500¢
    const evt = invoicePaid('in_dup', 'cus_1', PERIOD_START, PERIOD_END);

    await applyStripeFunding(evt, { tier: 'pro' });
    await applyStripeFunding(evt, { tier: 'pro' }); // redelivery

    expect(balanceOf('u1')!.monthlyRemainingCents).toBe(TIER_MONTHLY_ALLOWANCE_CENTS.pro);
    expect(ledgerOf('u1').filter((r) => r.entryType === 'monthly_grant' && r.stripeRef === 'in_dup')).toHaveLength(1);
  });
});

describe('credits flow — crash recovery (backfill reconcile)', () => {
  const PAST = () => new Date(Date.now() - 10 * 60 * 1000); // older than the 5-min grace

  it('settles a pending ledger row, sweeps an orphan usage row, and bills a success:false row', async () => {
    seedUser('u1', 'cus_1', 'pro');
    // Give the user plenty of monthly credit to absorb the reconciled charges.
    store.wallets.push({
      id: `w_seed_${store.wallets.length + 1}`, ownerType: 'user', orgId: null, subjectType: null, subjectId: null, parentWalletId: null,
      userId: 'u1', monthlyRemainingCents: 5000, monthlyAllowanceCents: 5000,
      topupRemainingCents: 0, pendingMillicents: 0,
      monthlyPeriodStart: new Date(PERIOD_START * 1000), monthlyPeriodEnd: new Date(PERIOD_END * 1000),
      updatedAt: new Date(),
    });

    // (a) claimed-but-unsettled usage row: consume crashed after the claim insert. The
    // claim named its wallet (0305 NOT NULL), and the retry settles on exactly that one.
    store.creditLedger.push({
      id: 'led_pending', userId: 'u1', walletId: (balanceOf('u1') as { id?: string } | undefined)?.id, entryType: 'usage', bucket: 'monthly',
      amountCents: -1, appliedCents: null, chargeMillicents: chargeMc(1), // 150¢
      aiUsageLogId: 'log_pending', realCostCents: 100, markupBps: MARKUP_BPS,
      stripeRef: null, consumeStatus: 'pending', createdAt: PAST(),
    });

    // (b) orphan usage row: consume never ran at all (no ledger entry).
    store.aiUsageLogs.push({ keySource: 'managed', id: 'log_orphan', userId: 'u1', walletId: rootWalletId('u1'), cost: 1, timestamp: PAST(), success: true }); // 150¢

    // (c) errored-but-billable row: success:false but tokens were spent (cost > 0).
    store.aiUsageLogs.push({ keySource: 'managed', id: 'log_failed', userId: 'u1', walletId: rootWalletId('u1'), cost: 0.5, timestamp: PAST(), success: false }); // 75¢

    // (d) BYOK (ADR 0009): a call on the person's own OpenRouter key was never owed: never swept.
    store.aiUsageLogs.push({ keySource: 'user_key', id: 'log_own_key', userId: 'u1', walletId: rootWalletId('u1'), cost: 2, timestamp: PAST(), success: true });

    const result = await backfillCredits();

    // pending row re-settled; both orphan rows swept (success flag is irrelevant — cost is what matters).
    expect(result.retried).toBe(1);
    expect(result.orphans).toBe(2);

    const led = store.creditLedger.find((r) => r.id === 'led_pending')!;
    expect(led.consumeStatus).toBe('applied');
    expect(led.appliedCents).toBe(-150);

    // Each orphan now has a settled usage ledger row.
    expect(ledgerOf('u1').filter((r) => r.entryType === 'usage' && r.aiUsageLogId === 'log_orphan')).toHaveLength(1);
    expect(ledgerOf('u1').filter((r) => r.entryType === 'usage' && r.aiUsageLogId === 'log_failed')).toHaveLength(1);

    // 5000 − 150 (pending) − 150 (orphan) − 75 (failed) = 4625
    expect(balanceOf('u1')!.monthlyRemainingCents).toBe(4625);
  });

  it('drains a backlog larger than one BATCH across multiple passes', async () => {
    seedUser('u1', 'cus_1', 'business');
    store.wallets.push({
      id: `w_seed_${store.wallets.length + 1}`, ownerType: 'user', orgId: null, subjectType: null, subjectId: null, parentWalletId: null,
      userId: 'u1', monthlyRemainingCents: 1_000_000, monthlyAllowanceCents: 1_000_000,
      topupRemainingCents: 0, pendingMillicents: 0,
      monthlyPeriodStart: new Date(PERIOD_START * 1000), monthlyPeriodEnd: new Date(PERIOD_END * 1000),
      updatedAt: new Date(),
    });

    // 205 orphans > BATCH(200): the cron must loop a second pass to clear the tail.
    const N = 205;
    for (let i = 0; i < N; i++) {
      store.aiUsageLogs.push({ keySource: 'managed', id: `orphan_${i}`, userId: 'u1', walletId: rootWalletId('u1'), cost: 0.01, timestamp: PAST(), success: true });
    }

    const result = await backfillCredits();

    expect(result.orphans).toBe(N);
    expect(ledgerOf('u1').filter((r) => r.entryType === 'usage')).toHaveLength(N);
  });

  it("recovers a crashed source:'terminal' usage row at MACHINE_MARKUP_BPS end-to-end, not the shared AI markup", async () => {
    // Whole-system proof of the PR #1955 crash-recovery fix: a terminal usage row
    // reached aiUsageLogs (writeAiUsage completed) but the process crashed before
    // consumeCredits ever claimed a ledger row for it — so there is NO stored markup
    // to replay. The orphan sweep must reconstruct the terminal floor from the row's
    // `source` field, through the REAL computeBackfillActions -> consumeCredits path
    // (not mocked), landing a ledger row stamped with MACHINE_MARKUP_BPS.
    seedUser('u1', 'cus_1', 'business');
    store.wallets.push({
      id: `w_seed_${store.wallets.length + 1}`, ownerType: 'user', orgId: null, subjectType: null, subjectId: null, parentWalletId: null,
      userId: 'u1', monthlyRemainingCents: 5000, monthlyAllowanceCents: 5000,
      topupRemainingCents: 0, pendingMillicents: 0,
      monthlyPeriodStart: new Date(PERIOD_START * 1000), monthlyPeriodEnd: new Date(PERIOD_END * 1000),
      updatedAt: new Date(),
    });
    store.aiUsageLogs.push({ keySource: 'managed',
      id: 'log_terminal_orphan', userId: 'u1', walletId: rootWalletId('u1'), cost: 1, timestamp: PAST(), success: true, source: 'terminal',
    });

    const result = await backfillCredits();

    expect(result.orphans).toBe(1);
    const led = ledgerOf('u1').find((r) => r.aiUsageLogId === 'log_terminal_orphan')!;
    expect(led.markupBps).toBe(MACHINE_MARKUP_BPS);
    expect(led.chargeMillicents).toBe(Math.round(1 * (MACHINE_MARKUP_BPS / 10000) * 100_000));
  });
});

describe('credits flow — monthly reset', () => {
  it('does NOT refill a FREE user whose period has expired — the starter grant is one-time (blocked at 0)', async () => {
    seedUser('u1', 'cus_1', 'free'); // free = one-time grant (TIER_ALLOWANCE_REFILLS.free === false)
    // Drained balance whose period already ended yesterday.
    const periodEnd = new Date(Date.now() - 24 * 60 * 60 * 1000);
    store.wallets.push({
      id: `w_seed_${store.wallets.length + 1}`, ownerType: 'user', orgId: null, subjectType: null, subjectId: null, parentWalletId: null,
      userId: 'u1', monthlyRemainingCents: 0, monthlyAllowanceCents: 500,
      topupRemainingCents: 0, pendingMillicents: 0,
      monthlyPeriodStart: new Date(Date.now() - 40 * 24 * 60 * 60 * 1000),
      monthlyPeriodEnd: periodEnd,
      updatedAt: new Date(),
    });

    const gate = await canConsumeAI('u1', 'free', { spend: PERSONAL_SPEND });
    expect(gate).toEqual({ allowed: false, reason: 'out_of_credits' });
    expect(balanceOf('u1')!.monthlyRemainingCents).toBe(0); // NOT refilled
    expect(balanceOf('u1')!.monthlyPeriodEnd!.getTime()).toBe(periodEnd.getTime()); // window NOT advanced
    expect(ledgerOf('u1').filter((r) => r.entryType === 'monthly_grant')).toHaveLength(0); // no grant row
  });

  it('a FREE user keeps spending carried starter credit after the window expires (no refill, no expiry)', async () => {
    seedUser('u1', 'cus_1', 'free');
    store.wallets.push({
      id: `w_seed_${store.wallets.length + 1}`, ownerType: 'user', orgId: null, subjectType: null, subjectId: null, parentWalletId: null,
      userId: 'u1', monthlyRemainingCents: 200, monthlyAllowanceCents: 500,
      topupRemainingCents: 0, pendingMillicents: 0,
      monthlyPeriodStart: new Date(Date.now() - 40 * 24 * 60 * 60 * 1000),
      monthlyPeriodEnd: new Date(Date.now() - 24 * 60 * 60 * 1000),
      updatedAt: new Date(),
    });

    const gate = await canConsumeAI('u1', 'free', { spend: PERSONAL_SPEND });
    expect(gate).toMatchObject({ allowed: true, reason: 'ok' });
    expect(balanceOf('u1')!.monthlyRemainingCents).toBe(200); // untouched by any reset
  });

  it('a FREE user who bought a top-up BEFORE their first AI call still gets the starter grant, once, on top of the top-up', async () => {
    seedUser('u1', 'cus_1', 'free');
    // A credit-pack checkout creates the balance row bare: no period stamped.
    await applyStripeFunding(creditPackCheckout('cs_1', 'cus_1', 2500));
    expect(balanceOf('u1')).toMatchObject({ monthlyRemainingCents: 0, topupRemainingCents: 2500, monthlyPeriodEnd: null });

    const first = await canConsumeAI('u1', 'free', { spend: PERSONAL_SPEND });
    expect(first).toMatchObject({ allowed: true, reason: 'ok' });
    expect(balanceOf('u1')!.monthlyRemainingCents).toBe(TIER_MONTHLY_ALLOWANCE_CENTS.free);
    expect(balanceOf('u1')!.topupRemainingCents).toBe(2500); // top-up untouched
    expect(balanceOf('u1')!.monthlyPeriodEnd).not.toBeNull();
    const grants = ledgerOf('u1').filter((r) => r.entryType === 'monthly_grant');
    expect(grants).toHaveLength(1);
    expect(String(grants[0].stripeRef)).toBe('free-init-u1');

    // Second call: nothing further.
    await canConsumeAI('u1', 'free', { spend: PERSONAL_SPEND });
    expect(balanceOf('u1')!.monthlyRemainingCents).toBe(TIER_MONTHLY_ALLOWANCE_CENTS.free);
    expect(ledgerOf('u1').filter((r) => r.entryType === 'monthly_grant')).toHaveLength(1);
  });

  it('a brand-new FREE user gets the one-time starter grant on first call, and only once', async () => {
    seedUser('u1', 'cus_1', 'free');

    const first = await canConsumeAI('u1', 'free', { spend: PERSONAL_SPEND });
    expect(first).toMatchObject({ allowed: true, reason: 'ok' });
    expect(balanceOf('u1')!.monthlyRemainingCents).toBe(TIER_MONTHLY_ALLOWANCE_CENTS.free);
    const grants = ledgerOf('u1').filter((r) => r.entryType === 'monthly_grant');
    expect(grants).toHaveLength(1);
    expect(String(grants[0].stripeRef)).toBe('free-init-u1');

    // Age the window past its end: still no second grant.
    balanceOf('u1')!.monthlyPeriodEnd = new Date(Date.now() - 24 * 60 * 60 * 1000);
    const second = await canConsumeAI('u1', 'free', { spend: PERSONAL_SPEND });
    expect(second).toMatchObject({ allowed: true, reason: 'ok' });
    expect(ledgerOf('u1').filter((r) => r.entryType === 'monthly_grant')).toHaveLength(1);
  });

  it('paid user with expired window, a live subscription, and ZERO carry is blocked (no credits — invoice.paid owns the refill)', async () => {
    seedUser('u3', 'cus_3', 'pro');
    seedLiveSubscription('u3');
    store.wallets.push({
      id: `w_seed_${store.wallets.length + 1}`, ownerType: 'user', orgId: null, subjectType: null, subjectId: null, parentWalletId: null,
      userId: 'u3', monthlyRemainingCents: 0, monthlyAllowanceCents: 1500,
      topupRemainingCents: 0, pendingMillicents: 0,
      monthlyPeriodStart: new Date(Date.now() - 40 * 24 * 60 * 60 * 1000),
      monthlyPeriodEnd: new Date(Date.now() - 24 * 60 * 60 * 1000),
      updatedAt: new Date(),
    });

    const gate = await canConsumeAI('u3', 'pro', { spend: PERSONAL_SPEND });
    expect(gate).toEqual({ allowed: false, reason: 'out_of_credits' });
    expect(balanceOf('u3')!.monthlyRemainingCents).toBe(0); // gate does NOT refill; invoice.paid does
  });

  it('paid user with expired window and NO live subscription (comped account) is NOT rolled by the gate — the period sweep owns that reset (ew9v06jeb)', async () => {
    seedUser('u5', 'cus_5', 'business');
    store.subscriptions.push({ id: 'sub_u5_old', userId: 'u5', status: 'incomplete_expired' });
    const periodEnd = new Date(Date.now() - 24 * 60 * 60 * 1000);
    store.wallets.push({
      id: `w_seed_${store.wallets.length + 1}`, ownerType: 'user', orgId: null, subjectType: null, subjectId: null, parentWalletId: null,
      userId: 'u5', monthlyRemainingCents: 0, monthlyAllowanceCents: 10000,
      topupRemainingCents: 0, pendingMillicents: 0,
      monthlyPeriodStart: new Date(Date.now() - 40 * 24 * 60 * 60 * 1000),
      monthlyPeriodEnd: periodEnd,
      updatedAt: new Date(),
    });

    const gate = await canConsumeAI('u5', 'business', { spend: PERSONAL_SPEND });
    expect(gate).toEqual({ allowed: false, reason: 'out_of_credits' });
    expect(balanceOf('u5')!.monthlyRemainingCents).toBe(0);
    expect(balanceOf('u5')!.monthlyPeriodEnd!.getTime()).toBe(periodEnd.getTime());
    expect(ledgerOf('u5').filter((r) => r.entryType === 'monthly_grant')).toHaveLength(0);
  });

  it('paid user with expired window, a live subscription, and carry credits CAN spend (rollover — carry is always spendable)', async () => {
    seedUser('u4', 'cus_4', 'pro');
    seedLiveSubscription('u4');
    store.wallets.push({
      id: `w_seed_${store.wallets.length + 1}`, ownerType: 'user', orgId: null, subjectType: null, subjectId: null, parentWalletId: null,
      userId: 'u4', monthlyRemainingCents: 400, monthlyAllowanceCents: 1500,
      topupRemainingCents: 0, pendingMillicents: 0,
      monthlyPeriodStart: new Date(Date.now() - 40 * 24 * 60 * 60 * 1000),
      monthlyPeriodEnd: new Date(Date.now() - 24 * 60 * 60 * 1000),
      updatedAt: new Date(),
    });

    const gate = await canConsumeAI('u4', 'pro', { spend: PERSONAL_SPEND });
    expect(gate).toMatchObject({ allowed: true, reason: 'ok' });

    // Spend 150¢ ($1) from carry during the expiry gap — should draw monthly.
    await consumeCredits({ aiUsageLogId: 'log_gap', userId: 'u4', walletId: rootWalletId('u4'), costDollars: 1 });
    expect(balanceOf('u4')!.monthlyRemainingCents).toBe(250); // 400 - 150 = 250 carry remaining

    // Renewal fires: adds full allowance to whatever remains.
    await applyStripeFunding(invoicePaid('in_4', 'cus_4', PERIOD_START, PERIOD_END), { tier: 'pro' });
    expect(balanceOf('u4')!.monthlyRemainingCents).toBe(250 + TIER_MONTHLY_ALLOWANCE_CENTS.pro); // carry + the new grant
  });

  it('lazy-inits a brand-new user with a period-stamped allowance, then a paid invoice rolls over (adds allowance to remaining)', async () => {
    seedUser('u2', 'cus_2', 'pro');

    // No balance row yet → gate lazy-inits from the tier allowance and allows.
    const gate = await canConsumeAI('u2', 'pro', { spend: PERSONAL_SPEND });
    expect(gate).toMatchObject({ allowed: true, reason: 'ok' });
    expect(balanceOf('u2')!.monthlyRemainingCents).toBe(TIER_MONTHLY_ALLOWANCE_CENTS.pro);
    expect(balanceOf('u2')!.monthlyPeriodEnd).not.toBeNull();

    // Spend some, then invoice.paid ADDS the allowance to the remaining balance (rollover).
    await consumeCredits({ aiUsageLogId: 'log_x', userId: 'u2', walletId: rootWalletId('u2'), costDollars: 1 }); // 150¢
    const carry = TIER_MONTHLY_ALLOWANCE_CENTS.pro - 150;
    expect(balanceOf('u2')!.monthlyRemainingCents).toBe(carry);
    const lazyInitPeriodStart = balanceOf('u2')!.monthlyPeriodStart!.getTime();
    const lazyInitPeriodEnd = balanceOf('u2')!.monthlyPeriodEnd!.getTime();

    await applyStripeFunding(invoicePaid('in_2', 'cus_2', PERIOD_START, PERIOD_END), { tier: 'pro' });
    // MONEY-2: this invoice's period began at (or a hair before) the clock the lazy-init
    // stamped, so it funds ONCE — the allowance adds to the carried balance (rollover) —
    // but it must not rewind or restart the root clock that drive allocations draw on.
    expect(balanceOf('u2')!.monthlyRemainingCents).toBe(carry + TIER_MONTHLY_ALLOWANCE_CENTS.pro); // rollover: carry + the new grant
    expect(balanceOf('u2')!.monthlyPeriodEnd!.getTime()).toBe(lazyInitPeriodEnd);
    expect(balanceOf('u2')!.monthlyPeriodStart!.getTime()).toBe(lazyInitPeriodStart);
  });
});

describe('credits flow — sub-cent accrual', () => {
  it('accumulates sub-cent charges via the fractional remainder; nothing is lost', async () => {
    seedUser('u1', 'cus_1', 'free');
    store.wallets.push({
      id: `w_seed_${store.wallets.length + 1}`, ownerType: 'user', orgId: null, subjectType: null, subjectId: null, parentWalletId: null,
      userId: 'u1', monthlyRemainingCents: 100, monthlyAllowanceCents: 500,
      topupRemainingCents: 0, pendingMillicents: 0,
      monthlyPeriodStart: new Date(PERIOD_START * 1000), monthlyPeriodEnd: new Date(PERIOD_END * 1000),
      updatedAt: new Date(),
    });

    // Each call: cost $0.004 → 600 millicents (0.6¢) — strictly sub-cent.
    const perCallMc = chargeMc(0.004);
    expect(perCallMc).toBe(600);

    // 3 calls → 1800 mc total → 1 whole cent debited, 800 mc carried.
    for (let i = 0; i < 3; i++) {
      await consumeCredits({ aiUsageLogId: `sub_${i}`, userId: 'u1', walletId: rootWalletId('u1'), costDollars: 0.004 });
    }
    expect(balanceOf('u1')!.monthlyRemainingCents).toBe(99); // exactly 1¢ so far
    expect(balanceOf('u1')!.pendingMillicents).toBe(800); // remainder carried, not lost

    // A 4th call crosses the next whole cent: 800 + 600 = 1400 → debit 1, carry 400.
    await consumeCredits({ aiUsageLogId: 'sub_3', userId: 'u1', walletId: rootWalletId('u1'), costDollars: 0.004 });
    expect(balanceOf('u1')!.monthlyRemainingCents).toBe(98);
    expect(balanceOf('u1')!.pendingMillicents).toBe(400);

    // Conservation: total charged mc == debited cents * 1000 + carried remainder.
    const totalMc = perCallMc * 4;
    const debitedCents = 100 - balanceOf('u1')!.monthlyRemainingCents;
    expect(debitedCents * 1000 + balanceOf('u1')!.pendingMillicents).toBe(totalMc);
  });
});

describe('credits flow — shortfall / debt', () => {
  it('floors the balance at 0 and records a debt adjustment equal to the uncovered remainder', async () => {
    seedUser('u1', 'cus_1', 'free');
    store.wallets.push({
      id: `w_seed_${store.wallets.length + 1}`, ownerType: 'user', orgId: null, subjectType: null, subjectId: null, parentWalletId: null,
      userId: 'u1', monthlyRemainingCents: 10, monthlyAllowanceCents: 500,
      topupRemainingCents: 0, pendingMillicents: 0,
      monthlyPeriodStart: new Date(PERIOD_START * 1000), monthlyPeriodEnd: new Date(PERIOD_END * 1000),
      updatedAt: new Date(),
    });

    // $1 of cost → 150¢ charge, but only 10¢ available → 140¢ uncovered.
    await consumeCredits({ aiUsageLogId: 'log_debt', userId: 'u1', walletId: rootWalletId('u1'), costDollars: 1 });

    // Balance floored at 0 (never negative — the DB CHECK invariant).
    expect(balanceOf('u1')!.monthlyRemainingCents).toBe(0);
    expect(balanceOf('u1')!.topupRemainingCents).toBe(0);

    // The usage row records what ACTUALLY left the balance; a separate adjustment row holds the debt.
    const usage = ledgerOf('u1').find((r) => r.entryType === 'usage' && r.aiUsageLogId === 'log_debt')!;
    expect(usage.appliedCents).toBe(-10);
    const debt = ledgerOf('u1').find((r) => r.entryType === 'adjustment' && r.aiUsageLogId === 'log_debt')!;
    expect(debt).toBeDefined();
    expect(debt.amountCents).toBe(-140);

    // Books reconcile: sum of applied decrements == the balance delta (−10).
    const appliedSum = ledgerOf('u1')
      .filter((r) => r.entryType === 'usage')
      .reduce((s, r) => s + (r.appliedCents as number), 0);
    expect(appliedSum).toBe(-10);
  });
});

describe('credits flow — billing disabled (tenant/onprem)', () => {
  it('gate is unlimited and consume/fund/backfill are no-ops', async () => {
    H.isBillingEnabled.mockReturnValue(false);
    seedUser('u1', 'cus_1', 'pro');

    expect(await canConsumeAI('u1', 'pro', { spend: PERSONAL_SPEND })).toEqual({ allowed: true, reason: 'unlimited' });

    await consumeCredits({ aiUsageLogId: 'log_1', userId: 'u1', walletId: rootWalletId('u1'), costDollars: 5 });
    await applyStripeFunding(invoicePaid('in_1', 'cus_1', PERIOD_START, PERIOD_END), { tier: 'pro' });
    const result = await backfillCredits();

    expect(result).toEqual({ retried: 0, orphans: 0, unattributed: 0, expiredHolds: 0 });
    expect(store.creditLedger).toHaveLength(0);
    expect(store.wallets).toHaveLength(0);
  });
});

describe('credits flow — async cost reconcile (/generation drift correction)', () => {
  const TEN_MIN_AGO = () => new Date(Date.now() - 10 * 60 * 1000);

  function seedBalance(userId: string, partial: Partial<{ monthly: number; topup: number; debt: number }> = {}) {
    store.wallets.push({
      id: `w_seed_${store.wallets.length + 1}`, ownerType: 'user', orgId: null, subjectType: null, subjectId: null, parentWalletId: null,
      userId,
      monthlyRemainingCents: partial.monthly ?? 1000,
      monthlyAllowanceCents: 1000,
      topupRemainingCents: partial.topup ?? 0,
      pendingMillicents: 0,
      debtCents: partial.debt ?? 0,
      monthlyPeriodStart: null,
      monthlyPeriodEnd: null,
      updatedAt: new Date(),
    });
  }

  function seedPendingUsage(id: string, userId: string, costDollars: number, generationIds: string[] | null, attempts = 0) {
    store.aiUsageLogs.push({ keySource: 'managed',
      id,
      userId,
      cost: costDollars,
      timestamp: TEN_MIN_AGO(),
      success: true,
      metadata: generationIds === null ? {} : { generationIds },
      reconcileStatus: 'pending',
      reconcileAttempts: attempts,
      reconciledAt: null,
    });
  }

  // Reconcile only CORRECTS an already-billed call, so a base `usage` ledger row must
  // exist for the aiUsageLogId or the row is deferred (see hasUsageLedgerRow). Seed one.
  function seedUsageLedger(aiUsageLogId: string, userId: string) {
    // Every usage row carries its wallet (0305 NOT NULL): the user's seeded personal root.
    const walletId = balanceWalletId(userId);
    store.creditLedger.push({
      id: `led_${aiUsageLogId}`, userId, walletId, entryType: 'usage', bucket: 'monthly',
      amountCents: -150, appliedCents: -150, chargeMillicents: 150_000, aiUsageLogId,
      realCostCents: 100, markupBps: 15000, stripeRef: null, reconcileGenerationKey: null,
      consumeStatus: 'applied', createdAt: new Date(),
    });
  }

  const usageRow = (id: string) => store.aiUsageLogs.find((r) => r.id === id) as
    | { reconcileStatus: string; reconcileAttempts: number }
    | undefined;
  const adjustments = (userId: string) => ledgerOf(userId).filter((r) => r.entryType === 'adjustment');
  const balanceWalletId = (userId: string) => (balanceOf(userId) as { id?: string } | undefined)?.id ?? null;

  it('corrects an undercharge: authoritative cost > billed → adjustment + extra debit', async () => {
    seedBalance('u1', { monthly: 1000 });
    seedPendingUsage('log_1', 'u1', 1.0, ['gen-1']); // billed 100¢ real
    seedUsageLedger('log_1', 'u1');
    const fetcher: GenerationFetcher = async () => ({ totalCost: 1.1 }); // authoritative $1.10

    const r = await reconcileOpenRouterCosts({ fetcher });

    expect(r).toMatchObject({ fetched: 1, corrected: 1, unavailable: 0, skipped: 0 });
    expect(usageRow('log_1')!.reconcileStatus).toBe('reconciled');
    // 10¢ real delta × 1.5 = 15¢ extra charge → monthly 1000 − 15 = 985.
    expect(balanceOf('u1')!.monthlyRemainingCents).toBe(985);
    const adj = adjustments('u1');
    expect(adj).toHaveLength(1);
    expect(adj[0]).toMatchObject({ aiUsageLogId: 'log_1', reconcileGenerationKey: 'gen-1', appliedCents: -15 });
    // WAL-5: the correction lands on the wallet the corrected charge was billed to.
    expect(adj[0].walletId).toBe(store.creditLedger.find((r) => r.id === 'led_log_1')!.walletId);
    expect(adj[0].walletId).toBe(balanceWalletId('u1'));
  });

  it('corrects an overcharge: authoritative cost < billed → refund pays down debt first', async () => {
    seedBalance('u1', { monthly: 1000, debt: 50 });
    seedPendingUsage('log_1', 'u1', 1.0, ['gen-1']); // billed 100¢
    seedUsageLedger('log_1', 'u1');
    const fetcher: GenerationFetcher = async () => ({ totalCost: 0.8 }); // authoritative $0.80

    const r = await reconcileOpenRouterCosts({ fetcher });

    expect(r.corrected).toBe(1);
    // 20¢ delta × 1.5 = 30¢ refund → pays down 50¢ debt to 20¢ (topup stays 0).
    expect(balanceOf('u1')!.debtCents).toBe(20);
    expect(balanceOf('u1')!.topupRemainingCents).toBe(0);
  });

  it('leaves a within-tolerance row reconciled with no adjustment', async () => {
    seedBalance('u1', { monthly: 1000 });
    seedPendingUsage('log_1', 'u1', 1.0, ['gen-1']); // billed 100¢
    seedUsageLedger('log_1', 'u1');
    const fetcher: GenerationFetcher = async () => ({ totalCost: 1.02 }); // 2¢ drift < 5% band

    const r = await reconcileOpenRouterCosts({ fetcher });

    expect(r).toMatchObject({ fetched: 1, corrected: 0 });
    expect(usageRow('log_1')!.reconcileStatus).toBe('reconciled');
    expect(adjustments('u1')).toHaveLength(0);
    expect(balanceOf('u1')!.monthlyRemainingCents).toBe(1000);
  });

  it('keeps a not-yet-available generation pending and bumps its attempt count', async () => {
    seedBalance('u1');
    seedPendingUsage('log_1', 'u1', 1.0, ['gen-1'], 0);
    seedUsageLedger('log_1', 'u1');
    const fetcher: GenerationFetcher = async () => 'not_found';

    const r = await reconcileOpenRouterCosts({ fetcher });

    expect(r).toMatchObject({ fetched: 0, corrected: 0, unavailable: 0 });
    expect(usageRow('log_1')!.reconcileStatus).toBe('pending');
    expect(usageRow('log_1')!.reconcileAttempts).toBe(1);
  });

  it('gives up after the attempt budget is exhausted → unavailable', async () => {
    seedBalance('u1');
    seedPendingUsage('log_1', 'u1', 1.0, ['gen-1'], 5); // COST_RECONCILE_MAX_ATTEMPTS = 6
    seedUsageLedger('log_1', 'u1');
    const fetcher: GenerationFetcher = async () => 'not_found';

    const r = await reconcileOpenRouterCosts({ fetcher });

    expect(r.unavailable).toBe(1);
    expect(usageRow('log_1')!.reconcileStatus).toBe('unavailable');
  });

  it('is idempotent: a re-run over the same generation set inserts no second adjustment', async () => {
    seedBalance('u1', { monthly: 1000 });
    seedPendingUsage('log_1', 'u1', 1.0, ['gen-1']);
    seedUsageLedger('log_1', 'u1');
    const fetcher: GenerationFetcher = async () => ({ totalCost: 1.1 });

    await reconcileOpenRouterCosts({ fetcher });
    expect(balanceOf('u1')!.monthlyRemainingCents).toBe(985);
    expect(adjustments('u1')).toHaveLength(1);

    // Simulate a lost status update (row back to 'pending') and re-run: the reconcile-key
    // unique arbiter makes the claim a no-op, so the balance is NOT debited twice.
    usageRow('log_1')!.reconcileStatus = 'pending';
    await reconcileOpenRouterCosts({ fetcher });

    expect(adjustments('u1')).toHaveLength(1);
    expect(balanceOf('u1')!.monthlyRemainingCents).toBe(985);
  });

  it('marks a row with no generation ids skipped (never fetches)', async () => {
    seedBalance('u1');
    seedPendingUsage('log_1', 'u1', 1.0, null); // metadata has no generationIds
    let called = false;
    const fetcher: GenerationFetcher = async () => { called = true; return 'not_found'; };

    const r = await reconcileOpenRouterCosts({ fetcher });

    expect(r.skipped).toBe(1);
    expect(called).toBe(false);
    expect(usageRow('log_1')!.reconcileStatus).toBe('skipped');
  });

  it('defers (no adjustment, no fetch) when the base usage charge has not been billed yet', async () => {
    // No usage ledger row for log_1 → consumeCredits hasn't run. Correcting now would
    // leave the base charge unbilled AND mask it from credit-backfill's orphan sweep.
    seedBalance('u1', { monthly: 1000 });
    seedPendingUsage('log_1', 'u1', 1.0, ['gen-1']);
    let called = false;
    const fetcher: GenerationFetcher = async () => { called = true; return { totalCost: 1.1 }; };

    const r = await reconcileOpenRouterCosts({ fetcher });

    expect(r).toMatchObject({ fetched: 0, corrected: 0 });
    expect(called).toBe(false); // no /generation fetch spent on a not-yet-billed row
    expect(adjustments('u1')).toHaveLength(0); // nothing inserted to mask the orphan
    expect(usageRow('log_1')!.reconcileStatus).toBe('pending'); // deferred for a later run
    expect(usageRow('log_1')!.reconcileAttempts).toBe(1);
    expect(balanceOf('u1')!.monthlyRemainingCents).toBe(1000); // balance untouched
  });

  it('draws from monthly carry even when the billing period has expired (rollover: no use-it-or-lose-it)', async () => {
    // Balance row with a period that ended yesterday — rollover means carry is still spendable.
    store.wallets.push({
      id: `w_seed_${store.wallets.length + 1}`, ownerType: 'user', orgId: null, subjectType: null, subjectId: null, parentWalletId: null,
      userId: 'u1', monthlyRemainingCents: 1000, monthlyAllowanceCents: 1000,
      topupRemainingCents: 0, pendingMillicents: 0, debtCents: 0,
      monthlyPeriodStart: new Date(Date.now() - 40 * 24 * 60 * 60 * 1000),
      monthlyPeriodEnd: new Date(Date.now() - 24 * 60 * 60 * 1000), // expired yesterday
      updatedAt: new Date(),
    });
    seedPendingUsage('log_1', 'u1', 1.0, ['gen-exp']); // billed 100¢
    seedUsageLedger('log_1', 'u1');
    const fetcher: GenerationFetcher = async () => ({ totalCost: 1.1 }); // authoritative $1.10

    const r = await reconcileOpenRouterCosts({ fetcher });

    expect(r).toMatchObject({ fetched: 1, corrected: 1 });
    // 10¢ real delta × 1.5 markup = 15¢ extra debit; drawn from monthly carry (not blocked by expiry).
    expect(balanceOf('u1')!.monthlyRemainingCents).toBe(985);
    const adj = adjustments('u1');
    expect(adj).toHaveLength(1);
    expect(adj[0]).toMatchObject({ aiUsageLogId: 'log_1', appliedCents: -15 });
  });
});

describe('credits flow — per-user/day exposure cap (fund → consume past the cap → denied)', () => {
  afterEach(() => {
    delete process.env.DAILY_USER_EXPOSURE_CAP_CENTS;
  });

  it('denies the next call once the day\'s charged spend would exceed the cap, while credits remain', async () => {
    process.env.DAILY_USER_EXPOSURE_CAP_CENTS = '200'; // 200¢/day ceiling
    seedUser('u1', 'cus_1', 'pro'); // pro = 900¢ monthly — far above the daily cap
    await applyStripeFunding(invoicePaid('in_1', 'cus_1', PERIOD_START, PERIOD_END), { tier: 'pro' });
    expect(balanceOf('u1')!.monthlyRemainingCents).toBe(TIER_MONTHLY_ALLOWANCE_CENTS.pro);

    // CALL 1: $1 real → 150¢ charged. day total 0 + EST(25) < 200 → allowed.
    let g = await canConsumeAI('u1', 'pro', { spend: PERSONAL_SPEND });
    expect(g).toMatchObject({ allowed: true, reason: 'ok' });
    await consumeCredits({ aiUsageLogId: 'log_1', userId: 'u1', walletId: rootWalletId('u1'), costDollars: 1, holdId: g.holdId });

    // CALL 2: day total 150¢ + EST(25) = 175 < 200 → still allowed.
    g = await canConsumeAI('u1', 'pro', { spend: PERSONAL_SPEND });
    expect(g.allowed).toBe(true);
    await consumeCredits({ aiUsageLogId: 'log_2', userId: 'u1', walletId: rootWalletId('u1'), costDollars: 1, holdId: g.holdId });

    // CALL 3: day total now 300¢ — already over the 200¢ cap → denied by the backstop,
    // NOT by credits (monthly still has 600¢). No hold is reserved on the denial.
    expect(balanceOf('u1')!.monthlyRemainingCents).toBe(TIER_MONTHLY_ALLOWANCE_CENTS.pro - 300);
    g = await canConsumeAI('u1', 'pro', { spend: PERSONAL_SPEND });
    expect(g).toEqual({ allowed: false, reason: 'daily_cap_exceeded' });
    expect(store.creditHolds).toHaveLength(0);
  });
});

describe('credits flow — every row names the personal root wallet (WAL-5 (partial))', () => {
  it('WAL-5 (partial): funding, gate and settle all write against ONE personal root wallet, and every ledger and hold row names it', async () => {
    seedUser('u1', 'cus_1', 'pro');
    await applyStripeFunding(invoicePaid('in_w5', 'cus_1', PERIOD_START, PERIOD_END), { tier: 'pro' });
    await applyStripeFunding(creditPackCheckout('cs_w5', 'cus_1', 1000));

    const gate = await canConsumeAI('u1', 'pro', { spend: PERSONAL_SPEND });
    expect(gate.allowed).toBe(true);
    const heldWallets = store.creditHolds.filter((h) => h.userId === 'u1').map((h) => h.walletId);

    await consumeCredits({ aiUsageLogId: 'log_w5', userId: 'u1', walletId: rootWalletId('u1'), costDollars: 1, holdId: gate.holdId });

    const roots = store.wallets.filter((w) => w.userId === 'u1');
    expect(roots).toHaveLength(1);
    const rootId = roots[0].id;
    expect(heldWallets).toEqual([rootId]);
    const ledger = ledgerOf('u1');
    expect(ledger.map((r) => r.entryType).sort()).toEqual(['monthly_grant', 'topup_purchase', 'usage']);
    for (const row of ledger) expect(row.walletId).toBe(rootId);
  });

  it('WAL-5 (partial): a first AI call for a user with no wallet creates exactly one, and a settle against it names it', async () => {
    seedUser('u2', 'cus_2', 'free');
    const gate = await canConsumeAI('u2', 'free', { spend: PERSONAL_SPEND });
    expect(gate.allowed).toBe(true);
    await consumeCredits({ aiUsageLogId: 'log_w5_first', userId: 'u2', walletId: rootWalletId('u2'), costDollars: 0.01, holdId: gate.holdId });

    const roots = store.wallets.filter((w) => w.userId === 'u2');
    expect(roots).toHaveLength(1);
    for (const row of ledgerOf('u2')) expect(row.walletId).toBe(roots[0].id);
  });
});
