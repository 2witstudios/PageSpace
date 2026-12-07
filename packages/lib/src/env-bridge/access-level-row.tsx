'use client';

/**
 * The two owner-only controls that live on a computer's ROW in settings
 * (LEN-11, LEN-13) — written once, here, so Classic and Imago show the same
 * level and offer the same control.
 *
 * - `AccessLevelControl`: ONE setting for what an assistant may do on the
 *   computer — Files only / Ask me / Full access — changeable without opening
 *   anything. Choosing Full access shows the same single warning and asks for
 *   the same confirmation the Desktop dialog does, before anything is saved.
 *   Beside it, when the machine has reported a lower level than the one chosen
 *   (its own policy file can lower and never raise), the row says so.
 * - `AgentExceptionsControl`: add, change and remove one exception per
 *   assistant — the owner's assistant, or one agent page — No access, or Ask
 *   me while the computer is at Full access. Full access is never an
 *   exception: an exception can only lower.
 *
 * Both are plain HTML and injected I/O: the page that renders the row supplies
 * the PATCH (`setLevel`, `setExceptions`) and, on demand, the drive's agent
 * pages. Nothing here knows an app's fetcher, toast or design tokens.
 */
import React, { useEffect, useRef, useState } from 'react';
import { ACCESS_LEVEL_LABELS, ACCESS_LEVEL_SUMMARIES, FULL_ACCESS_WARNING, type AccessLevel } from './access-level';
import type { AgentException, AgentExceptionLevel } from './agent-exceptions';

/** The three levels in rising order — the same three words every surface uses. */
export const ACCESS_LEVEL_ORDER: readonly AccessLevel[] = ['files_only', 'ask_me', 'full_access'];

/** What a row reports back to the page that renders it (the page decides how to show it). */
export interface RowMessage {
  kind: 'ok' | 'warn' | 'error';
  text: string;
  detail?: string;
}

/** `global` for the owner's assistant, `page:<id>` for an agent page. */
export function agentKeyOf(exception: AgentException): string {
  return exception.agent === 'global' ? 'global' : `page:${exception.pageId}`;
}

/** The list with ONE assistant's exception replaced — `null` removes it. Pure: the only place the stored shape is built. */
export function withException(list: readonly AgentException[], agentKey: string, level: AgentExceptionLevel | null): AgentException[] {
  const kept = list.filter((exception) => agentKeyOf(exception) !== agentKey);
  if (level === null) return kept;
  const added: AgentException = agentKey === 'global' ? { agent: 'global', level } : { agent: 'page', pageId: agentKey.slice('page:'.length), level };
  return [...kept, added];
}

const buttonClass = 'rounded-md border px-3 py-1.5 text-sm font-medium disabled:opacity-50';
const selectClass = 'rounded-md border bg-background px-2 py-1 text-sm disabled:opacity-50';
const mutedClass = 'text-xs opacity-70';

/** Whether an Ask me exception does anything on a computer at this level: only on Full access, where the computer would otherwise not ask. */
export function askMeOffered(computerLevel: AccessLevel | null): boolean {
  return computerLevel === 'full_access';
}

/** What the machine said about a level that was saved (LEN-8): the outcome kinds of `AccessLevelNotifyOutcome`, as an older server may omit entirely. */
export type AccessLevelSaveMachine =
  | 'acknowledged'
  | 'already_acknowledged'
  | 'unacknowledged'
  | 'no_live_socket'
  | 'delivery_in_flight'
  | 'unauthorized_socket'
  | 'signing_key_unavailable';

/** What saving a level comes back as — the row's honest report of whether the machine has it yet (LEN-8). */
export interface AccessLevelSaveAnswer {
  machine?: AccessLevelSaveMachine;
  /** The level the MACHINE said it applies; `null` when it signed that it runs nothing. Absent from an older server's answer. */
  effectiveLevel?: AccessLevel | null;
}

/**
 * The one sentence to show after a level was saved: said differently when the
 * machine has not confirmed it, applies a lower one, or runs nothing at all.
 * Nothing here claims more than the machine signed.
 */
export function describeLevelSave(label: string, level: AccessLevel, answer: AccessLevelSaveAnswer | void): RowMessage {
  const applied = answer !== undefined && (answer.machine === 'acknowledged' || answer.machine === 'already_acknowledged');
  if (!applied) {
    return { kind: 'ok', text: `${label} is set to ${ACCESS_LEVEL_LABELS[level]}. The computer has not confirmed it yet; PageSpace sends it again until it does.` };
  }
  // The machine signed that it applies NO level — it has no usable policy, so nothing runs on it. Said as it is:
  // until this was read as "not reported", and the sentence claimed the chosen level.
  if (answer.effectiveLevel === null) {
    return {
      kind: 'warn',
      text: `${label} is set to ${ACCESS_LEVEL_LABELS[level]}, but this computer reports that it runs nothing.`,
      detail: 'It has no usable policy, so no request will run on it until that is fixed on the computer itself.',
    };
  }
  // The machine's own policy file can lower the level: said beside the success, so the owner is not surprised by a question.
  const effective = answer.effectiveLevel ?? level;
  if (effective !== level) {
    return { kind: 'warn', text: `${label} now applies ${ACCESS_LEVEL_LABELS[effective]}.`, detail: `Its own policy file lowers the level you chose. A policy file can lower the level and never raise it.` };
  }
  return { kind: 'ok', text: `${label} now applies ${ACCESS_LEVEL_LABELS[effective]}.` };
}

export interface AccessLevelControlProps {
  /** Id prefix for the control's elements; one per row. */
  id: string;
  /** The computer's name, for messages. */
  label: string;
  /** `null`, or absent from an older server's answer, is a computer with no level yet. */
  accessLevel?: AccessLevel | null;
  /** The level the machine reported it applies (LEN-8); `null` until it has. */
  effectiveAccessLevel?: AccessLevel | null;
  /** Only the computer's owner may change it ([D-6]). */
  disabled?: boolean;
  /** PATCH the level; resolves with the route's answer. */
  setLevel: (accessLevel: AccessLevel) => Promise<AccessLevelSaveAnswer | void>;
  onChanged?: () => void;
  onMessage?: (message: RowMessage) => void;
}

export function AccessLevelControl({ id, label, accessLevel, effectiveAccessLevel, disabled = false, setLevel, onChanged, onMessage }: AccessLevelControlProps) {
  const [busy, setBusy] = useState(false);

  const apply = async (level: AccessLevel) => {
    setBusy(true);
    try {
      const answer = await setLevel(level);
      onMessage?.(describeLevelSave(label, level, answer));
      onChanged?.();
    } catch (error) {
      onMessage?.({ kind: 'error', text: `Could not change the access level of ${label}.`, detail: error instanceof Error ? error.message : 'Please try again.' });
    } finally {
      setBusy(false);
    }
  };

  const lowered = accessLevel !== null && accessLevel !== undefined && effectiveAccessLevel != null && effectiveAccessLevel !== accessLevel;

  return (
    <div className="flex flex-wrap items-center gap-2" data-testid={`${id}-access-level`}>
      <AccessLevelChoice id={id} label={label} accessLevel={accessLevel} disabled={disabled || busy} onChange={(level) => void apply(level)} />
      {lowered ? (
        <span className="basis-full text-xs text-amber-700 dark:text-amber-400" data-testid={`${id}-access-level-lowered`}>
          This computer reports that it applies {ACCESS_LEVEL_LABELS[effectiveAccessLevel!]}. Its own policy file lowers the level; a policy file can lower it and never raise it.
        </span>
      ) : null}
    </div>
  );
}

export interface AccessLevelChoiceProps {
  /** Id prefix for the choice's elements; one per control. */
  id: string;
  /** The computer, for the one question Full access asks. */
  label: string;
  /** `null`, or absent from an older server's answer, is a computer with no level yet. */
  accessLevel?: AccessLevel | null;
  disabled?: boolean;
  /** The accessible name of the select. Default: which computer the level is for. */
  ariaLabel?: string;
  /** A level once it is chosen — Full access only after its one confirmation. */
  onChange: (accessLevel: AccessLevel) => void;
}

/**
 * ONE choice of access level, wherever a computer's level is picked before it
 * is saved — the settings row (through `AccessLevelControl`, which saves it)
 * and the form that creates a computer. Written once so both show the same
 * three words, the same sentence for the chosen level, and ask the same one
 * question before Full access.
 */
export function AccessLevelChoice({ id, label, accessLevel: storedLevel, disabled = false, ariaLabel, onChange }: AccessLevelChoiceProps) {
  // An older server's answer carries no level: it reads as "none yet", and never throws a row.
  const accessLevel = storedLevel ?? null;
  // Widening to Full access is asked about ONCE per change, before anything is saved.
  const [confirmFullAccess, setConfirmFullAccess] = useState(false);

  const choose = (level: AccessLevel) => {
    if (level === 'full_access' && accessLevel !== 'full_access') {
      setConfirmFullAccess(true);
      return;
    }
    onChange(level);
  };

  return (
    <>
      <label className={mutedClass} htmlFor={`${id}-access-level-select`}>Access level</label>
      <select
        id={`${id}-access-level-select`}
        className={selectClass}
        value={accessLevel ?? ''}
        disabled={disabled}
        onChange={(event) => choose(event.target.value as AccessLevel)}
        aria-label={ariaLabel ?? `Access level for ${label}`}
        data-testid={`${id}-access-level-select`}
      >
        {accessLevel === null && (
          // A computer paired before levels existed: nothing is widened by guessing; the owner chooses.
          <option value="" disabled>Choose a level…</option>
        )}
        {ACCESS_LEVEL_ORDER.map((level) => (
          <option key={level} value={level} title={ACCESS_LEVEL_SUMMARIES[level]}>
            {ACCESS_LEVEL_LABELS[level]}
          </option>
        ))}
      </select>
      {accessLevel !== null ? <span className={mutedClass}>{ACCESS_LEVEL_SUMMARIES[accessLevel]}</span> : null}
      {accessLevel === 'full_access' ? <span className={`${mutedClass} basis-full`} data-testid={`${id}-access-level-warning`}>{FULL_ACCESS_WARNING}</span> : null}
      {confirmFullAccess ? (
        <div
          role="alertdialog"
          aria-labelledby={`${id}-full-access-title`}
          aria-describedby={`${id}-full-access-warning`}
          className="basis-full rounded-md border border-amber-500/50 bg-amber-500/5 p-3 text-sm"
          data-testid={`${id}-access-level-confirm`}
        >
          <p id={`${id}-full-access-title`} className="font-medium">Give {label} Full access?</p>
          <p id={`${id}-full-access-warning`} className={`mt-1 ${mutedClass}`}>{FULL_ACCESS_WARNING}</p>
          <div className="mt-2 flex gap-2">
            <button type="button" className={buttonClass} onClick={() => setConfirmFullAccess(false)} disabled={disabled}>Cancel</button>
            <button type="button" className={buttonClass} onClick={() => { setConfirmFullAccess(false); onChange('full_access'); }} disabled={disabled} data-testid={`${id}-access-level-confirm-button`}>
              Give Full access
            </button>
          </div>
        </div>
      ) : null}
    </>
  );
}

interface AgentLike {
  id: string;
  title: string;
}

export interface AgentExceptionsControlProps {
  id: string;
  /** Absent from an older server's answer ⇒ none. */
  agentExceptions?: readonly AgentException[];
  /** Absent ⇒ a computer with no level yet. */
  accessLevel?: AccessLevel | null;
  /** Only the computer's owner may change them ([D-6]). */
  disabled?: boolean;
  /** The agent pages an exception can name, loaded on demand (the drive's agents). */
  loadAgents?: () => Promise<ReadonlyArray<AgentLike>>;
  /** PATCH the whole list. */
  setExceptions: (next: readonly AgentException[]) => Promise<unknown>;
  onChanged?: () => void;
  onMessage?: (message: RowMessage) => void;
}

export function AgentExceptionsControl({ id, agentExceptions: storedExceptions, accessLevel, disabled = false, loadAgents, setExceptions, onChanged, onMessage }: AgentExceptionsControlProps) {
  // An older server's answer carries no list: it reads as "no exceptions", and never throws a row.
  const agentExceptions = storedExceptions ?? [];
  const [agents, setAgents] = useState<ReadonlyArray<AgentLike> | null>(null);
  const [busy, setBusy] = useState(false);

  /**
   * ONE LOAD AT A TIME, AND NEVER ONE PER RENDER (LEN-16). A failed load reports its error, the
   * parent re-renders on that message, and a load that ran on every render fetched again, reported
   * again and looped for as long as the request failed. Now: the in-flight load is shared (one
   * gesture fires focus, mouse down and click — that is one fetch), the automatic load runs once per
   * mount, and after a failure only the owner reaching for the add control tries again.
   */
  const inFlight = useRef(false);
  const autoLoadTried = useRef(false);

  /** The drive's agent pages, as far as this control has loaded them. */
  const loadMissingAgents = () => {
    if (inFlight.current || loadAgents === undefined) return;
    inFlight.current = true;
    void loadAgents()
      .then(
        (loaded) => setAgents(loaded),
        () => onMessage?.({ kind: 'error', text: 'Could not load the agents of this drive.' }),
      )
      .finally(() => {
        inFlight.current = false;
      });
  };

  // An exception that names an agent page is shown by its title: the drive's agents are fetched once, when such an exception exists.
  // Until they load (or when they cannot), it reads "An agent page".
  useEffect(() => {
    if (autoLoadTried.current || agents !== null || loadAgents === undefined || !agentExceptions.some((exception) => exception.agent === 'page')) return;
    autoLoadTried.current = true;
    loadMissingAgents();
  });

  /** Agent pages are loaded the moment the owner reaches for the add control, so its options are there when it opens. */
  const ensureAgents = () => {
    if (agents !== null) return;
    loadMissingAgents();
  };

  const nameOf = (agentKey: string): string => {
    if (agentKey === 'global') return 'Your assistant';
    const pageId = agentKey.slice('page:'.length);
    return agents?.find((agent) => agent.id === pageId)?.title ?? 'An agent page';
  };

  const save = async (agentKey: string, level: AgentExceptionLevel | null) => {
    setBusy(true);
    try {
      await setExceptions(withException(agentExceptions, agentKey, level));
      if (level === null) onMessage?.({ kind: 'ok', text: `${nameOf(agentKey)} now has this computer\u2019s access level again.` });
      onChanged?.();
    } catch (error) {
      onMessage?.({ kind: 'error', text: `Could not change the exception for ${nameOf(agentKey)}.`, detail: error instanceof Error ? error.message : 'Please try again.' });
    } finally {
      setBusy(false);
    }
  };

  const offered = askMeOffered(accessLevel ?? null);
  const excepted = new Set(agentExceptions.map(agentKeyOf));
  const addable = (agents ?? []).filter((agent) => !excepted.has(`page:${agent.id}`));

  return (
    <div className="flex flex-wrap items-center gap-2" data-testid={`${id}-agent-exceptions`}>
      <span className={mutedClass}>Exceptions for assistants</span>
      {agentExceptions.map((exception) => {
        const key = agentKeyOf(exception);
        const name = nameOf(key);
        // An Ask me exception stored while the computer was at Full access stays after the level is lowered.
        // It does nothing until the computer is at Full access again, and then applies as before. Said, so the chip is not a puzzle.
        const waitingForFullAccess = exception.level === 'ask_me' && !offered;
        return (
          <span key={key} className="inline-flex items-center gap-1 rounded-md border px-2 py-1 text-xs" data-agent={key} data-level={exception.level} data-testid={`${id}-exception-${key}`}>
            <span>
              {name}
              {waitingForFullAccess ? <span className={mutedClass}>{' '}(applies when this computer is at Full access)</span> : null}
            </span>
            <select
              className={`${selectClass} text-xs`}
              value={exception.level}
              disabled={disabled || busy}
              aria-label={`Exception for ${name}`}
              onChange={(event) => void save(key, event.target.value as AgentExceptionLevel)}
            >
              <option value="no_access">No access</option>
              {/* Ask me is offered only while the computer is at Full access; one already stored stays selectable so it can be changed. */}
              {offered || exception.level === 'ask_me' ? <option value="ask_me">Ask me</option> : null}
            </select>
            <button
              type="button"
              className="h-4 w-4 leading-none disabled:opacity-50"
              aria-label={`Remove the exception for ${name}`}
              disabled={disabled || busy}
              onClick={() => void save(key, null)}
              data-testid={`${id}-exception-remove-${key}`}
            >
              ×
            </button>
          </span>
        );
      })}
      <select
        className={selectClass}
        value=""
        disabled={disabled || busy}
        aria-label="Add an exception for an assistant"
        data-testid={`${id}-exception-add`}
        // "Your assistant" is the global exception: the built-in Imago and the Classic assistant alike (ADR 0007).
        title="Your assistant means Imago and the Classic assistant. An agent page is one agent of this computer's drive."
        // Agent pages are loaded the moment the control is focused or pointed at, so its options are there when it opens.
        onFocus={ensureAgents}
        onClick={ensureAgents}
        onMouseDown={ensureAgents}
        onChange={(event) => {
          const key = event.target.value;
          event.target.value = '';
          if (key.length === 0) return;
          void save(key, 'no_access');
        }}
      >
        <option value="">Add an exception…</option>
        {!excepted.has('global') ? <option value="global" title="Imago and the Classic assistant">Your assistant</option> : null}
        {addable.map((agent) => (
          <option key={agent.id} value={`page:${agent.id}`}>{agent.title}</option>
        ))}
      </select>
    </div>
  );
}
