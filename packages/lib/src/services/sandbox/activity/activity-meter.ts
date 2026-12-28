/**
 * The request side of machine activity: is there credit for it, and is it still going on?
 *
 * `fund` holds credits before activity starts and renews the hold while it goes on. `begin` marks a connection open
 * until its returned function is called; any number of them on one machine move one record forward. The record is in
 * the database, so web and realtime processes share it, and a restart loses at most `ACTIVITY_TICK_MS` of it. Whoever
 * calls `begin` keeps asking `fund` until it ends: one that stops asking stops counting (`ACTIVITY_UNASKED_MS`).
 *
 * Nothing here charges: `activity-settle.ts` does, later. Where nothing is billed both do nothing.
 */

import type { MachineActivityKind } from '@pagespace/db/schema/machine-activity';
import { releaseHold } from '../../../billing/credit-consume';
import type { ComputeCharge } from '../../../billing/compute-charge';
import type { ComputeGateResult } from '../../../billing/compute-gate';
import type { MachineFundingRefusal } from '../../../billing/machine-funding';
import { isBillingEnabled } from '../../../deployment-mode';
import { loggers } from '../../../logging/logger-config';
import { machineFundingRefusal } from '../can-run-code';
import { activityHoldCents, gateActivity, resolveActivityCharge } from './activity-charge';
import { ACTIVITY_GAP_MS, ACTIVITY_HOLD_TTL_MS, ACTIVITY_TICK_MS, ACTIVITY_UNASKED_MS, activityHolder, chargeColumns, chargeOfRow, sameActivityCharge, type MachineActivityPlace } from './activity-core';
import { dbActivityStore, type ActivityStore } from './activity-store';

/** A hold this recent is good without asking again. Shorter than the interval open connections ask on (a minute), so each asks anew. */
export const ACTIVITY_HOLD_FRESH_MS = 50_000;

/** How long a refusal, or a read-only answer, is reused. */
export const ACTIVITY_ANSWER_MS = 15_000;

/** Why whoever pays cannot cover this activity. `allowance_reached`: a daily or per-person limit, which credits do not lift. */
export type ActivityRefusal = MachineFundingRefusal | 'org_lapsed' | 'allowance_reached';

/** `unknown`: the check could not be made. It ends nothing, and is asked again next time. */
export type ActivityFunding = { ok: true } | { ok: false; reason: ActivityRefusal } | { ok: false; reason: 'unknown' };

const FUNDED: ActivityFunding = { ok: true };
const UNKNOWN: ActivityFunding = { ok: false, reason: 'unknown' };

/** An answer and when it was found out, which may be earlier than it was asked: that is what its age counts from. */
interface Answer { funding: ActivityFunding; from: number }

/** A gate's refusal as this activity's, or null when it is no reason to stop: too many runs at once is not a shortage of credits. */
export function activityRefusalOf(gate: Extract<ComputeGateResult, { allowed: false }>): ActivityRefusal | null {
  switch (gate.orgRefusal ?? gate.reason) {
    case 'concurrency_limit':
    case 'too_many_in_flight':
      return null;
    case 'org_wallet_unavailable':
    case 'org_wallet_paused':
    case 'org_wallet_empty':
    case 'org_lapsed':
      return (gate.orgRefusal ?? gate.reason) as ActivityRefusal;
    case 'org_member_cap_reached':
    case 'daily_cap_exceeded':
      return 'allowance_reached';
    default:
      return 'no_credits';
  }
}

export interface ActivityMeterDeps {
  billingEnabled(): boolean;
  store: ActivityStore;
  resolveCharge(place: MachineActivityPlace): Promise<ComputeCharge | null>;
  gate(charge: ComputeCharge, estCostCents: number): Promise<ComputeGateResult>;
  releaseHold(holdId: string): Promise<void>;
  /** Read-only: why this charge could not be held right now, or null. */
  fundingRefusal(charge: ComputeCharge): Promise<MachineFundingRefusal | null>;
  now(): number;
  log: { warn(message: string, context?: Record<string, unknown>): void };
}

export interface ActivityMeter {
  /** Hold credits for this activity, or renew the hold. Ask before it starts and again while it goes on. */
  fund(kind: MachineActivityKind, place: MachineActivityPlace): Promise<ActivityFunding>;
  /** Whether `fund` would be refused, without holding anything. */
  peek(kind: MachineActivityKind, place: MachineActivityPlace): Promise<ActivityFunding>;
  /** The activity is going on until the returned function is called. Never throws, never waits. */
  begin(kind: MachineActivityKind, place: MachineActivityPlace): () => void;
}

interface Going {
  open: number;
  /** When `fund` was last asked for it. */
  askedAt: number;
  /** When it was last known to be going on, and how much of that is written. */
  seenAt: number;
  writtenAt: number;
  writing: boolean;
  timer: ReturnType<typeof setInterval>;
}

const keyOf = (kind: MachineActivityKind, place: MachineActivityPlace) => `${kind}:${place.machine}`;

export function createActivityMeter(deps: ActivityMeterDeps): ActivityMeter {
  const { store } = deps;
  const going = new Map<string, Going>();
  const since = (at: number) => new Date(at - ACTIVITY_GAP_MS);
  const complain = (message: string, error: unknown) => deps.log.warn(message, { error: error instanceof Error ? error.message : String(error) });

  async function newStretch(kind: MachineActivityKind, place: MachineActivityPlace, charge: ComputeCharge, at: number, holdId: string | null, heldAt: Date | null) {
    const holder = activityHolder(place);
    if (holder === null) throw new Error('machine activity: the machine has no holder');
    await store.insert({
      kind, machine: place.machine, ...holder, driveId: place.driveId, ...chargeColumns(charge),
      startedAt: new Date(at), lastSeenAt: new Date(at), holdId, heldAt,
    });
  }

  /** Release what this machine and kind still holds, so there is one hold for them however many stretches there were. */
  async function letGo(kind: MachineActivityKind, { machine }: MachineActivityPlace, keepNewest: boolean) {
    for (const holdId of await store.takeHolds({ machine, kind, keepNewest })) await deps.releaseHold(holdId);
  }

  async function hold(kind: MachineActivityKind, place: MachineActivityPlace): Promise<Answer> {
    const at = deps.now();
    const now = (funding: ActivityFunding): Answer => ({ funding, from: at });
    const current = await store.findCurrent({ machine: place.machine, kind, seenSince: since(at) });
    if (current?.heldAt && at - current.heldAt.getTime() < ACTIVITY_HOLD_FRESH_MS) return { funding: FUNDED, from: current.heldAt.getTime() };

    const charge = await deps.resolveCharge(place);
    if (charge === null) return now(UNKNOWN);

    // Nothing going on yet, or someone else pays from now on: a new stretch, once it is covered.
    if (current === null || !sameActivityCharge(chargeOfRow(current), charge)) {
      // What is held goes first, here and below, or it would count against the payer.
      await letGo(kind, place, false);
      const gate = await deps.gate(charge, activityHoldCents(0));
      const refusal = gate.allowed ? null : activityRefusalOf(gate);
      if (refusal !== null) return now({ ok: false, reason: refusal });
      const holdId = gate.allowed ? gate.holdId ?? null : null;
      try {
        await newStretch(kind, place, charge, at, holdId, new Date(at));
      } catch (error) {
        if (holdId !== null) await deps.releaseHold(holdId);
        throw error;
      }
      // Another process may have started one at the same moment: the newest keeps its hold.
      await letGo(kind, place, true);
      return now(FUNDED);
    }

    const heldAt = new Date(at);
    if (!(await store.claimHold({ id: current.id, readHeldAt: current.heldAt, at: heldAt }))) return now(FUNDED);
    let holdId: string | null = null;
    try {
      await letGo(kind, place, false);
      const unsettledMs = current.lastSeenAt.getTime() - (current.settledThrough ?? current.startedAt).getTime();
      const gate = await deps.gate(charge, activityHoldCents(unsettledMs));
      const refusal = gate.allowed ? null : activityRefusalOf(gate);
      if (gate.allowed) holdId = gate.holdId ?? null;
      // A refused renewal leaves nothing that looks fresh, so every process hears the refusal for itself.
      await store.setHold({ id: current.id, holdId, heldAt: refusal === null ? heldAt : null });
      return now(refusal === null ? FUNDED : { ok: false, reason: refusal });
    } catch (error) {
      if (holdId !== null) await deps.releaseHold(holdId);
      await store.setHold({ id: current.id, holdId: null, heldAt: null }).catch(() => undefined);
      throw error;
    }
  }

  async function look(kind: MachineActivityKind, place: MachineActivityPlace): Promise<Answer> {
    const at = deps.now();
    const now = (funding: ActivityFunding): Answer => ({ funding, from: at });
    const current = await store.findCurrent({ machine: place.machine, kind, seenSince: since(at) });
    // A hold still standing proves the payer is covered: its own reservation must not make them look short.
    if (current?.holdId && current.heldAt && at - current.heldAt.getTime() < ACTIVITY_HOLD_TTL_MS) return now(FUNDED);
    const charge = await deps.resolveCharge(place);
    if (charge === null) return now(UNKNOWN);
    const reason = await deps.fundingRefusal(charge);
    return now(reason === null ? FUNDED : { ok: false, reason });
  }

  /** One page load is many requests: those that arrive together share one answer, and it is kept for a moment. */
  function remembering(ask: typeof hold, keepOk: number): ActivityMeter['fund'] {
    const answers = new Map<string, { until: number; answer: Promise<ActivityFunding> }>();
    return (kind, place) => {
      if (!deps.billingEnabled()) return Promise.resolve(FUNDED);
      const at = deps.now();
      const key = keyOf(kind, place);
      const known = answers.get(key);
      if (known !== undefined && at < known.until) return known.answer;
      for (const [other, entry] of answers) if (at >= entry.until) answers.delete(other);
      const asked = ask(kind, place).catch((error: unknown): Answer => {
        complain('machine activity: the credit check could not be made', error);
        return { funding: UNKNOWN, from: at };
      });
      const entry = { until: at + keepOk, answer: asked.then(({ funding }) => funding) };
      answers.set(key, entry);
      void asked.then(({ funding, from }) => {
        if (funding.ok) entry.until = from + keepOk;
        else entry.until = funding.reason === 'unknown' ? at : at + ACTIVITY_ANSWER_MS;
      });
      return entry.answer;
    };
  }

  async function write(kind: MachineActivityKind, place: MachineActivityPlace, state: Going) {
    if (state.writing || state.seenAt <= state.writtenAt) return;
    state.writing = true;
    const at = state.seenAt;
    try {
      if (!(await store.touch({ machine: place.machine, kind, seenSince: since(at), at: new Date(at) }))) {
        const charge = await deps.resolveCharge(place);
        if (charge !== null) await newStretch(kind, place, charge, at, null, null);
      }
      state.writtenAt = at;
    } catch (error) {
      complain('machine activity: the record could not be moved forward and is tried again', error);
    } finally {
      state.writing = false;
    }
  }

  const fund = remembering(hold, ACTIVITY_HOLD_FRESH_MS);
  return {
    fund(kind, place) {
      const state = going.get(keyOf(kind, place));
      if (state !== undefined) state.askedAt = deps.now();
      return fund(kind, place);
    },
    peek: remembering(look, ACTIVITY_ANSWER_MS),
    begin(kind, place) {
      if (!deps.billingEnabled()) return () => undefined;
      const key = keyOf(kind, place);
      let state = going.get(key);
      if (state === undefined) {
        const started: Going = {
          open: 0, askedAt: 0, seenAt: 0, writtenAt: 0, writing: false,
          timer: setInterval(() => {
            if (started.open > 0) {
              if (deps.now() - started.askedAt < ACTIVITY_UNASKED_MS) started.seenAt = deps.now();
            } else if (started.seenAt <= started.writtenAt || deps.now() - started.seenAt > ACTIVITY_GAP_MS) {
              clearInterval(started.timer);
              going.delete(key);
              return;
            }
            void write(kind, place, started);
          }, ACTIVITY_TICK_MS),
        };
        started.timer.unref?.();
        going.set(key, started);
        state = started;
      }
      const mine = state;
      mine.open += 1;
      mine.askedAt = mine.seenAt = deps.now();
      // The first connection is written at once; the timer carries the rest, so a page load is one write.
      if (mine.seenAt - mine.writtenAt >= ACTIVITY_TICK_MS) void write(kind, place, mine);
      let ended = false;
      return () => {
        if (ended) return;
        ended = true;
        mine.open -= 1;
        if (deps.now() - mine.askedAt < ACTIVITY_UNASKED_MS) mine.seenAt = deps.now();
      };
    },
  };
}

let processMeter: ActivityMeter | null = null;

/** This process's meter. */
export function machineActivityMeter(): ActivityMeter {
  processMeter ??= createActivityMeter({
    billingEnabled: isBillingEnabled,
    store: dbActivityStore,
    resolveCharge: resolveActivityCharge,
    gate: gateActivity,
    releaseHold,
    fundingRefusal: machineFundingRefusal,
    now: Date.now,
    log: loggers.system,
  });
  return processMeter;
}
