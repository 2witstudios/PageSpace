'use client';

import { isAssistantDefaultUnavailable } from '@pagespace/lib/drive-envs/env-contract';

import { useCallback, useId, useMemo, useRef, useState } from 'react';
import { Boxes, Laptop, Plus, SquareTerminal, Zap } from 'lucide-react';
import { ImagoOrb } from '@/imago/ui/metal/imago-orb/imago-orb';
import { AgentOrb } from '@/imago/ui/metal/agent-orb/agent-orb';
import { toast } from 'sonner';
import { useImagoAgents } from '@/imago/ui/chat/use-chat-data/use-chat-data';
import { imagoPageIdOf } from '@/imago/ui/chat/chat-agents/chat-agents';
import { useAuth } from '@/hooks/useAuth';
import { useSWRConfig } from 'swr';

import {
  CommandDialog,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
  CommandSeparator,
} from '@/components/ui/command';
import { ApiRequestError, post } from '@/lib/auth/auth-fetch';
import { useAgentSurfaceStore } from '@/stores/agents/useAgentSurfaceStore';
import { useAgentWorkspaceStore } from '@/stores/agent-workspace/useAgentWorkspaceStore';
import { useDriveEnvs, driveEnvsKey } from '@/hooks/drive-envs/useDriveEnvs';
import { reportDriveEnvWriteFailure } from '@/hooks/drive-envs/drive-env-writes';
import { useDriveStore } from '@/hooks/useDrive';
import { useTouchDevice } from '@/hooks/useTouchDevice';
import { canManageDrive } from '@/hooks/usePermissions';
import { isHomeDrive } from '@pagespace/lib/services/drive-guards';
import { useEditingSession } from '@/stores/useEditingSession';
import type { DriveWithAgents } from '@/hooks/page-agents/usePageAgents';
import { MAX_DRIVE_ENV_LABEL_LENGTH, MAX_DRIVE_ENV_NAME_LENGTH, type DriveEnvDTO } from '@pagespace/lib/drive-envs/env-contract';
import { DEFAULT_ACCESS_LEVEL, type AccessLevel } from '@pagespace/lib/env-bridge/access-level';
import { AccessLevelChoice } from '@pagespace/lib/env-bridge/access-level-row';
import { canSelectAssistantEnvironment } from '@pagespace/lib/permissions/local-environment-access';
import { workspaceLabelOf } from '@/lib/agent-workspaces/workspace-label';
import { openComputerSetup } from '@/lib/open-computer-setup';
import { LocalEnvEnrollmentPanel, type LocalEnvEnrollmentIssue } from '@/components/agents/LocalEnvEnrollment';

export type SpawnKind = 'agent' | 'shell' | 'assistant';

/**
 * What the create step asks for. A cloud sandbox is the default and the common
 * case, and its request body is `{ name }` — byte-identical to before a
 * substrate existed. A LOCAL environment ([D-3]: the user's own machine as a
 * substrate of an ordinary environment) also names the machine and carries its
 * ACCESS LEVEL (LEN-7) — the one setting the per-operation policy used to be.
 */
type NewEnvironmentInput = { name: string; substrate: 'sprite' } | { name: string; substrate: 'local'; label: string; accessLevel: AccessLevel };

/**
 * A local create's handoff, held until the person has read it: the env it
 * belongs to and the one-time code the API returned. Rendered from this and
 * from nothing else — there is no endpoint that returns an existing code.
 */
interface PendingEnrollment {
  envName: string;
  machineLabel: string;
  issue: LocalEnvEnrollmentIssue;
}

/** What the palette's first step picked — drives the naming step's placeholder and spawn() call. */
export interface SpawnPick {
  kind: SpawnKind;
  agentPageId: string | null;
  /** What a blank name gives the session: the server's label for the agent, "Shell", or "Imago". */
  label: string;
  /**
   * WHERE the session runs, in three states rather than two.
   *
   * `undefined` = not chosen yet, which is what makes the environment step
   * appear; `null` = the ephemeral default (the session owns its own sandbox,
   * gone when it ends); a string = the drive environment it runs INSIDE,
   * sharing that environment's persistent filesystem with every other session
   * in it. The `undefined`/`null` split is load-bearing: "ephemeral" is a real
   * choice a user makes, not the absence of one, so it cannot be the same value
   * as "has not answered yet".
   *
   * A drive with no environments never shows the step, and the pick goes
   * straight to naming with this left unset — the flow is byte-for-byte what it
   * was before environments existed.
   */
  envId?: string | null;
  useAssistantDefault?: boolean;
}

/**
 * The session-spawn flow, shared by every place that starts a new agent
 * session: the sidebar's search-header "+", each drive group's inline "+",
 * and the Agents surface's own "New session" header CTA. Owns the two-step
 * palette (pick a target, then name it) and the POST itself, so none of its
 * callers duplicate the naming/landing/error-toast details.
 *
 * Takes the caller's agent directory (from `usePageAgents`) rather than
 * fetching it internally — callers that already have one (the sidebar) don't
 * pay for a second, differently-scoped fetch, and callers that don't (the
 * header) fetch their own and pass it in.
 *
 * `onSpawned` is for callers that hold their own cache of sessions (the
 * sidebar's `onChanged`) — it fires right before landing in the new session,
 * same timing the sidebar's inline version used.
 */
export function useSpawnSession(
  { agentsByDrive, isLoading: agentsLoading, localEnvsEnabled = false }: { agentsByDrive: DriveWithAgents[]; isLoading: boolean; localEnvsEnabled?: boolean },
  onSpawned?: () => void,
) {
  const selectConversation = useAgentSurfaceStore((state) => state.selectConversation);
  const selectSession = useAgentSurfaceStore((state) => state.selectSession);

  /**
   * The OPENING: which drive this palette was opened for, and — when it was
   * opened from one environment's row — which environment that row already
   * answered "where should it run?" with. Both belong to the opening rather
   * than to the pick, which does not exist until the target step is answered,
   * so they live and die together instead of as two states that could disagree.
   */
  const [spawnTarget, setSpawnTarget] = useState<{
    driveId: string | null;
    driveName: string | null;
    /** The row's environment, or null when the flow was opened without one. */
    envId: string | null;
  } | null>(null);
  // Set once a target (agent/shell/assistant) is picked in the palette's first
  // step — its presence is what swaps the dialog to the naming step. Null
  // driveId + kind 'assistant' is the only shape `openAssistantSpawn` ever
  // produces (it skips the picker entirely).
  const [spawnPick, setSpawnPick] = useState<SpawnPick | null>(null);
  const [spawning, setSpawning] = useState(false);
  const [defaultUnavailable, setDefaultUnavailable] = useState(false);
  /**
   * Which step asked for a new environment, or null when none did.
   *
   * It is both the "is the create step on screen" flag and the return address:
   * from the target step, creating one returns THERE (the environment now
   * exists and the env step will offer it); from the env step, the newly
   * created environment is the answer to the question that step was asking, so
   * the flow goes straight on to naming with it selected.
   */
  const [newEnvFrom, setNewEnvFrom] = useState<'target' | 'env' | null>(null);
  /**
   * The enrollment code of a LOCAL environment just created, until dismissed.
   *
   * Set whenever a local create lands — NOT gated on `flowToken` like the rest
   * of the continuation, and that is the point: the code exists on the wire
   * exactly once, so a create that lands after the palette was closed must
   * still put it in front of the person rather than drop it. (Losing it is
   * recoverable now — the row offers "Show a new code" — but recoverable is
   * not a reason to lose it.) While set, the palette is open on this step
   * regardless of whether a spawn flow is still on screen behind it.
   */
  const [enrollment, setEnrollment] = useState<PendingEnrollment | null>(null);
  /**
   * WHICH OPENING OF THIS PALETTE A DEFERRED ANSWER BELONGS TO.
   *
   * Creating an environment is a network round trip, and the flow that started
   * it can be gone by the time it lands: Escape closes the palette while the
   * POST is still out, and the next thing the user opens is a DIFFERENT flow,
   * with its own target and possibly its own drive. Without something to check
   * against, the late continuation writes into whatever is on screen now — it
   * would select an environment belonging to another drive, drop the row preset
   * the new flow was opened with, or close a create step the user is typing in.
   *
   * Bumped on every open and every close, so a continuation can ask whether the
   * flow it belongs to is still the one in front of the user. Only the STATE
   * continuation is gated: the environment really was created, so its toast and
   * its cache write stand either way.
   */
  const flowToken = useRef(0);

  const spawn = useCallback(
    async (input: {
      driveId: string | null;
      /**
       * `undefined` OMITS the field — "no opinion", which the route answers
       * with its own default (the agent's env, or Home). `null` is the explicit
       * ephemeral choice ("New sandbox"). The two are different requests.
       */
      envId: string | null | undefined;
      agentPageId: string | null;
      kind: SpawnKind;
      name: string;
      useHomeForSession?: boolean;
    }) => {
      if (spawning) return;
      setSpawning(true);
      setDefaultUnavailable(false);
      const envField = input.envId === undefined ? {} : { envId: input.envId };
      try {
        if (input.kind === 'shell') {
          const created = await post<{ session: { workspaceId: string }; shellId: string; shellName: string }>(
            '/api/agent-workspaces',
            { driveId: input.driveId, ...envField, firstThing: 'shell', name: input.name },
          );
          setSpawnTarget(null);
          setSpawnPick(null);
          onSpawned?.();
          // useAgentSurfaceStore has no shell concept — land by selecting the
          // session there, then placing the node directly on the workspace
          // store. The shell's NAME is no longer passed: a node holds an id and
          // nothing else, and the title is resolved per viewer beside the tree
          // (`targets[]`), so the pane header and the sidebar row now read the
          // same authorized answer instead of two independently-carried copies.
          selectSession(created.session.workspaceId);
          useAgentWorkspaceStore.getState().openShell(created.session.workspaceId, created.shellId);
          return;
        }
        const created = await post<{ session: { workspaceId: string }; conversationId: string; agentPageId?: string | null }>(
          '/api/agent-workspaces',
          { driveId: input.driveId, ...envField, agentPageId: input.agentPageId, name: input.name, ...(input.useHomeForSession && { useHomeForSession: true }) },
        );
        setSpawnTarget(null);
        setSpawnPick(null);
        onSpawned?.();
        // Land the user IN the new session's first conversation — no empty
        // state is ever visible.
        selectConversation({
          sessionId: created.session.workspaceId,
          conversationId: created.conversationId,
          agentId: created.agentPageId ?? input.agentPageId,
        });
      } catch (error) {
        if (error instanceof ApiRequestError && isAssistantDefaultUnavailable(error.body)) {
          setDefaultUnavailable(true);
          return;
        }
        console.error('Failed to start a session:', error);
        toast.error('Could not start a session', {
          description: error instanceof Error ? error.message : 'Please try again.',
        });
      } finally {
        setSpawning(false);
      }
    },
    [spawning, onSpawned, selectConversation, selectSession],
  );

  // A drive group's "+" opens the picker first so the naming step's
  // placeholder can reflect whichever agent/shell was chosen.
  const openSpawn = useCallback((driveId: string, driveName: string | null) => {
    flowToken.current += 1;
    setDefaultUnavailable(false);
    setSpawnTarget({ driveId, driveName, envId: null });
    setSpawnPick(null);
    setNewEnvFrom(null);
  }, []);

  /**
   * The same flow, opened from one ENVIRONMENT's row — its "+" in the sidebar.
   * The row is the answer to "where should it run?", so that step never appears
   * and the user picks a target and names it, exactly as they would in a drive
   * with no environments at all.
   */
  const openSpawnInEnv = useCallback((driveId: string, driveName: string | null, envId: string) => {
    flowToken.current += 1;
    setDefaultUnavailable(false);
    setSpawnTarget({ driveId, driveName, envId });
    setSpawnPick(null);
    setNewEnvFrom(null);
  }, []);

  // The Assistant group has nothing to pick (the assistant IS the
  // counterpart), so this skips straight to naming.
  const openAssistantSpawn = useCallback(() => {
    flowToken.current += 1;
    setDefaultUnavailable(false);
    setSpawnTarget({ driveId: null, driveName: null, envId: null });
    setSpawnPick({ kind: 'assistant', agentPageId: null, label: 'Imago' });
    setNewEnvFrom(null);
  }, []);

  /**
   * The user's Home drive, from the drive store — where an Assistant spawn
   * (opened with no drive) finds the environments it may run in. Null when the
   * store has not loaded it; the spawn then omits `envId` and the server's own
   * Home default applies.
   */
  const homeDriveId = useDriveStore(
    (state) => state.drives.find((drive) => isHomeDrive(drive) && !drive.isTrashed && drive.isOwned !== false)?.id ?? null,
  );
  /** An Assistant spawn — the one opening with no drive — whose environments are Home's. */
  const isAssistantInHome = spawnTarget?.driveId === null;
  /** The drive whose environments the palette offers: the target's, or Home's for an Assistant spawn. */
  const envsDriveId = spawnTarget ? (spawnTarget.driveId ?? homeDriveId) : null;

  const handleSubmitName = useCallback(
    (name: string, useHomeForSession = false) => {
      if (!spawnTarget || !spawnPick) return;
      const envId = spawnPick.envId;
      void spawn({
        // An env is always IN a drive, and a driveless spawn may not name one:
        // an Assistant spawn into one of Home's envs carries the Home drive.
        driveId: spawnPick.kind === 'assistant' && spawnPick.useAssistantDefault
          ? null
          : spawnTarget.driveId ?? (typeof envId === 'string' ? envsDriveId : null),
        // `undefined` — the step never asked (nothing to choose, or the listing
        // failed for an Assistant spawn) — is OMITTED, so the server applies
        // its default; `null` is the user's explicit ephemeral choice.
        envId,
        agentPageId: spawnPick.agentPageId,
        kind: spawnPick.kind,
        name,
        useHomeForSession,
      });
    },
    [spawn, spawnTarget, spawnPick, envsDriveId],
  );

  // The targeted drive's environments — ONE fetch, keyed on whichever drive the
  // palette is currently open for, and none at all while it is closed or the
  // target is the global assistant (which lives outside any drive and so has no
  // environments to offer). Shares its SWR key with the sidebar's environment
  // rows, so an environment created there is offered here without a second
  // request.
  // `isLoading` is consumed, not discarded, and that is load-bearing rather
  // than tidy: `envs` is `[]` BOTH while the listing is in flight and when the
  // drive genuinely has none, so a step decision that reads only `.length`
  // cannot tell "no environments" from "not answered yet". See `step` below.
  const {
    envs: paletteEnvs,
    isLoading: paletteEnvsLoading,
    error: paletteEnvsError,
    mutate: retryPaletteEnvs,
  } = useDriveEnvs(envsDriveId);

  const { user } = useAuth();
  const userId = user?.id;
  const { agents: builtinAgents, isLoading: builtinLoading } = useImagoAgents();
  const imagoPageId = imagoPageIdOf(builtinAgents);

  const targetDriveAgents = agentsByDrive.find((entry) => entry.driveId === spawnTarget?.driveId);
  const paletteAgents = useMemo(() => {
    if (!spawnTarget) return [];
    const agents = targetDriveAgents?.agents ?? [];
    if (spawnTarget.envId === null) return agents;
    const presetEnvironment = paletteEnvs.find((env) => env.id === spawnTarget.envId);
    return agents.filter((agent) => agent.id === imagoPageId
      ? canSelectAssistantEnvironment(presetEnvironment, userId)
      : agent.sandboxEnabled === true);
  }, [targetDriveAgents, imagoPageId, paletteEnvs, spawnTarget, userId]);

  // Home lists Imago's own page, which is then the one Imago row. Read before the environment
  // filter: where that machine is closed to Imago, no other row may offer Imago instead.
  const listsImagoPage = imagoPageId !== null && (targetDriveAgents?.agents ?? []).some((agent) => agent.id === imagoPageId);

  const canRunSandbox = targetDriveAgents?.sandboxEligible ?? true;
  // By the drive whose environments are offered: an Assistant spawn names no drive and offers Home's.
  const sandboxHomeOnly = agentsByDrive.find((entry) => entry.driveId === envsDriveId)?.sandboxHomeOnly ?? false;
  const targetDrive = useDriveStore((state) => state.drives.find((entry) => entry.id === spawnTarget?.driveId));
  // The directory normally supplies the permission alongside the agent rows.
  // A newly created drive, or a failed directory request, can use the drive
  // already in the store. The creation API still checks permission itself.
  const directoryCanCreate = targetDriveAgents?.canCreateEnvironment;
  const targetDriveLoading = useDriveStore((state) => state.isLoading) &&
    !targetDrive && directoryCanCreate === undefined;
  const canCreateEnv = !targetDrive?.isTrashed && (directoryCanCreate ?? canManageDrive(targetDrive));
  const canCreateLocalEnv = localEnvsEnabled;
  const newEnvNeedsPro = targetDriveAgents?.environmentsNeedPro ?? false;

  // An environment row filters the roster by its substrate and Imago's access.
  // Wait for those inputs before rendering any of the target commands.
  const hasPresetEnv = Boolean(spawnTarget?.envId);
  const targetsLoading = agentsLoading || targetDriveLoading ||
    (hasPresetEnv && (paletteEnvsLoading || builtinLoading));

  const { mutate: globalMutate } = useSWRConfig();

  /**
   * Create an environment from inside the palette, and answer what the palette
   * should do next — `'retry'` on the one refusal retyping fixes (a name
   * already taken), which keeps the step open with the user's text.
   *
   * On success it publishes the new environment into the SHARED environments
   * key, so the sidebar's rows show it without knowing this happened — and so
   * this palette's own next step is reading a listing that contains it.
   */
  const createEnvironment = useCallback(
    async (input: NewEnvironmentInput): Promise<'retry' | 'failed' | { envId: string; local: boolean }> => {
      const driveId = spawnTarget?.driveId;
      if (!driveId) return 'failed';
      let created: { env: DriveEnvDTO; enrollment?: LocalEnvEnrollmentIssue };
      try {
        // The cloud body is `{ name }` and nothing else — a user who never
        // wants a local env must not be able to tell this shipped.
        const body = input.substrate === 'local' ? { name: input.name, substrate: 'local', label: input.label, accessLevel: input.accessLevel } : { name: input.name };
        created = await post<{ env: DriveEnvDTO; enrollment?: LocalEnvEnrollmentIssue }>(`/api/drives/${encodeURIComponent(driveId)}/envs`, body);
      } catch (error) {
        // `'retry'` is the one refusal retyping fixes; everything else has been
        // toasted and is `'failed'`.
        return reportDriveEnvWriteFailure(error, 'Could not create the environment') === 'retry' ? 'retry' : 'failed';
      }
      // PUBLISHED, not merely re-asked for. A bare `mutate(key)` is only a
      // revalidation: the cache goes on holding the PREVIOUS listing until the
      // network answers, and `isLoading` stays false throughout because data is
      // already loaded (it flags a first load, not a refresh). So for the whole
      // width of that request the step machine — which decides on `envs.length`
      // and `isLoading` — reads "this drive has no environments" about a drive
      // that just got one, and the two ways that lands are both silent: a quick
      // pick goes straight to naming and spawns EPHEMERALLY into a drive whose
      // environment the user just deliberately made, or the response arrives
      // while they are typing a name and the form is swapped for the env step
      // mid-keystroke. Writing the row in first means the answer is already
      // true when the next render asks; the revalidation behind it only
      // confirms it, and settles the ordering the server sorts by.
      // Said out loud, because nothing else says it any more. The dialog this
      // replaced closed onto the sidebar, where the new row appearing WAS the
      // confirmation; the palette covers that, and the target step it returns
      // to looks identical to the one it left. The other environment writes
      // (delete, rebuild) already answer this way.
      toast.success(`Created “${created.env.name}”`);
      globalMutate(
        driveEnvsKey(driveId),
        (current?: { envs: DriveEnvDTO[] }) => {
          const known = current?.envs ?? [];
          // A revalidation already in flight may have brought it in first.
          return known.some((env) => env.id === created.env.id)
            ? { envs: known }
            : { envs: [...known, created.env] };
        },
        { revalidate: true },
      );
      // A LOCAL create carries the one-time code. Shown now, unconditionally —
      // see `enrollment` for why this is not behind the flow token.
      if (created.env.substrate === 'local' && created.enrollment) {
        setEnrollment({ envName: created.env.name, machineLabel: created.env.label, issue: created.enrollment });
      }
      return { envId: created.env.id, local: created.env.substrate === 'local' };
    },
    [spawnTarget, globalMutate],
  );

  const handleCreateEnv = useCallback(
    async (input: NewEnvironmentInput) => {
      const from = newEnvFrom;
      const token = flowToken.current;
      const result = await createEnvironment(input);
      // The flow that asked is gone — closed, or replaced by another opening.
      // Its answer must not be applied to whatever took its place.
      if (flowToken.current !== token) return;
      // Retryable: hold the step, with what the user typed still in it.
      if (result === 'retry') return;
      // Not retryable: hand them back the step they came from rather than
      // stranding them on a form that will refuse the same way again.
      if (result === 'failed') {
        setNewEnvFrom(null);
        return;
      }
      if (from === 'env' && !result.local) {
        // The environment the env step was asking about now exists, and it is
        // the answer: go on to naming with it selected rather than making the
        // user pick the thing they just created.
        setSpawnPick((current) => (current ? { ...current, envId: result.envId } : current));
      } else if (result.local) {
        // A LOCAL environment is not an answer yet: no machine has enrolled, so
        // a session bound to it would be refused (`not_connected`). The code
        // step is on screen on top of this flow; when it is dismissed, the env
        // step re-asks with the new environment listed, and any row preset is
        // dropped for the same reason as the target case below.
        setSpawnTarget((current) => (current ? { ...current, envId: null } : current));
      } else {
        // From the TARGET step, where the OPENING may already carry an
        // environment: this flow can have been started by one environment's "+"
        // in the sidebar, which pre-answered "where should it run?". Making a
        // NEW environment is a newer intent than that row's, and spawning into
        // the row's environment anyway would be the palette quietly overruling
        // what the user just did. Dropping the row's answer lets the env step
        // ask once, now with both to choose between.
        setSpawnTarget((current) => (current ? { ...current, envId: null } : current));
      }
      setNewEnvFrom(null);
    },
    [createEnvironment, newEnvFrom],
  );

  const paletteElement = (
    <SpawnSessionPalette
      open={spawnTarget !== null || enrollment !== null}
      driveName={spawnTarget?.driveName ?? null}
      agents={paletteAgents}
      targetsLoading={targetsLoading}
      imagoPageId={imagoPageId}
      listsImagoPage={listsImagoPage}
      inOwnHome={homeDriveId !== null && spawnTarget?.driveId === homeDriveId}
      userId={userId}
      envs={paletteEnvs}
      envsLoading={paletteEnvsLoading || (spawnPick?.kind === 'agent' && builtinLoading)}
      envsError={paletteEnvsError}
      envsErrorSkipsStep={isAssistantInHome}
      onRetryEnvs={retryPaletteEnvs}
      canRunSandbox={canRunSandbox}
      sandboxHomeOnly={sandboxHomeOnly}
      canCreateEnv={canCreateEnv}
      canCreateLocalEnv={canCreateLocalEnv}
      newEnvNeedsPro={newEnvNeedsPro}
      onConnectComputer={() => {
        const driveId = spawnTarget?.driveId;
        if (driveId) void openComputerSetup(driveId);
      }}
      enrollment={enrollment}
      onDismissEnrollment={() => setEnrollment(null)}
      newEnvFrom={newEnvFrom}
      onStartNewEnv={setNewEnvFrom}
      onCancelNewEnv={() => setNewEnvFrom(null)}
      onCreateEnv={handleCreateEnv}
      pick={spawnPick}
      spawning={spawning}
      onOpenChange={(open) => {
        if (open) return;
        flowToken.current += 1;
        setSpawnTarget(null);
        setSpawnPick(null);
        setNewEnvFrom(null);
        setEnrollment(null);
      }}
      onPickTarget={(pick) =>
        // The opening's environment, when it had one, is the answer the env
        // step would otherwise ask for — carried onto the pick so the step
        // machine reads it as already given.
        setSpawnPick({ ...pick, ...(spawnTarget?.envId != null && { envId: spawnTarget.envId }) })
      }
      defaultUnavailable={defaultUnavailable}
      onPickAssistantDefault={() => setSpawnPick((current) => current ? { ...current, useAssistantDefault: true, envId: undefined } : current)}
      onPickEnv={(envId) => setSpawnPick((current) => (current ? { ...current, envId } : current))}
      onSubmitName={handleSubmitName}
    />
  );

  return { openSpawn, openSpawnInEnv, openAssistantSpawn, spawning, paletteElement };
}

/**
 * The spawn palette for a new session, Raycast-style: search or arrow-key to
 * a target and hit Enter — the same keyboard-first pattern `QuickCreatePalette`
 * established for page creation, reused here so a future mouseless-navigation
 * pass has one command-palette idiom to build on, not two. Pick a target (an
 * agent, Shell, or Global Assistant — `openAssistantSpawn` skips straight past
 * this since it has nothing else to choose), say where it runs when the drive
 * has environments, then name the session. Naming is always the last step, even
 * for a one-click assistant spawn, so every session gets a deliberate name.
 *
 * CREATING an environment is here too, on both of the steps that talk about
 * them, and that is the whole reason it stopped being an icon button in the
 * sidebar: the selector that offers environments as somewhere to run is the
 * selector that should offer making one. From the target step it is reachable
 * even in a drive with none (where the env step never renders at all); from the
 * env step the environment just created becomes the answer to the question that
 * step was asking.
 */
function SpawnSessionPalette({
  open,
  driveName,
  agents,
  targetsLoading,
  imagoPageId,
  listsImagoPage,
  inOwnHome,
  userId,
  envs: allEnvs,
  envsLoading,
  envsError,
  envsErrorSkipsStep,
  onRetryEnvs,
  canRunSandbox,
  sandboxHomeOnly,
  canCreateEnv,
  canCreateLocalEnv,
  newEnvNeedsPro,
  onConnectComputer,
  enrollment,
  onDismissEnrollment,
  newEnvFrom,
  onStartNewEnv,
  onCancelNewEnv,
  onCreateEnv,
  pick,
  spawning,
  onOpenChange,
  onPickTarget,
  onPickEnv,
  onPickAssistantDefault,
  defaultUnavailable,
  onSubmitName,
}: {
  open: boolean;
  driveName: string | null;
  agents: DriveWithAgents['agents'];
  targetsLoading: boolean;
  imagoPageId: string | null;
  /** The drive lists Imago's own page, so the assistant without a page is not offered beside it. */
  listsImagoPage: boolean;
  /** The drive is the person's own Home, where only they read a session's name. */
  inOwnHome: boolean;
  userId: string | undefined;
  /**
   * The drive's environments. EMPTY IS THE COMMON CASE and it removes the step
   * entirely — a drive that has never made one never sees a question about it.
   *
   * Always read together with `envsLoading`: an empty array on its own does not
   * mean "this drive has none".
   */
  envs: DriveEnvDTO[];
  /**
   * Whether that listing is still in flight. The step machine WAITS on this
   * rather than treating a not-yet-arrived listing as an answer — see `step`.
   */
  envsLoading: boolean;
  /**
   * Whether that listing FAILED. The third fact `[]` collapses, and the one
   * that survives after `envsLoading` goes false — so it needs its own step
   * for the same reason loading did.
   */
  envsError: unknown;
  /**
   * A failed listing goes straight on to naming (with `envId` left unset, so
   * the server picks) instead of stopping on the error step. True for the
   * Assistant spawn, whose question is about Home's envs — a question the
   * server answers with Home anyway, so a failed read is no reason to block.
   */
  envsErrorSkipsStep: boolean;
  onRetryEnvs: () => void;
  /**
   * Whether the requester can actually run this drive's sandbox (the
   * actor-aware server verdict: kill switch + the payer's tier + the
   * requester's drive edit access). Unlike the in-session PanePicker's Shell
   * button, this item stays keyboard-navigable and selectable when
   * ineligible (cmdk's `disabled` removes an item from roving keyboard focus
   * entirely, which would make a hover-only tooltip unreachable by keyboard)
   * — instead it shows a persistent "Unavailable" label and redirects the
   * pick to a capability-neutral message rather than advancing to the
   * naming step.
   */
  canRunSandbox: boolean;
  /** Free plan: Home is the only place code runs, so an ephemeral sandbox is shown as Pro and not offered. */
  sandboxHomeOnly: boolean;
  /** Whether the requester can create an environment in the live drive. */
  canCreateEnv: boolean;
  /** Whether the create step may offer "This computer". */
  canCreateLocalEnv: boolean;
  /** The drive's payer is on a plan that allows no new environment: both ways to make one are shown as Pro and not offered. */
  newEnvNeedsPro: boolean;
  onConnectComputer: () => void;
  /** A just-created LOCAL env's one-time code, shown until dismissed; pre-empts every other step. */
  enrollment: PendingEnrollment | null;
  onDismissEnrollment: () => void;
  /**
   * Which step asked to create an environment, or null when none did. Doubles
   * as the create step's on-screen flag and its return address.
   */
  newEnvFrom: 'target' | 'env' | null;
  onStartNewEnv: (from: 'target' | 'env') => void;
  onCancelNewEnv: () => void;
  onCreateEnv: (input: NewEnvironmentInput) => Promise<void>;
  pick: SpawnPick | null;
  spawning: boolean;
  onOpenChange: (open: boolean) => void;
  onPickTarget: (pick: SpawnPick) => void;
  /** `null` is the ephemeral default — a real answer, not a cleared one. */
  onPickEnv: (envId: string | null) => void;
  onPickAssistantDefault: () => void;
  defaultUnavailable: boolean;
  onSubmitName: (name: string, useHomeForSession?: boolean) => void;
}) {
  const paletteId = useId();

  // The code step: it is not typed text, but it IS the one rendering of a
  // credential, and a refresh tearing it down would be the same loss as one
  // landing mid-type. (The create form registers its own, while mounted.)
  useEditingSession(`spawn-enrollment-${paletteId}`, enrollment !== null, 'form', {
    componentName: 'SpawnSessionPalette',
  });

  // WHICH OF THE FOUR STEPS IS ON SCREEN, decided in one place rather than by
  // ternaries that could disagree. The environment step exists only when there
  // is something to choose between: no environments in the drive means
  // `pick.envId` is never asked for and the flow is the original two steps.
  //
  // `'pending'` is the step that stops a race, and it is not cosmetic. The
  // listing is `[]` while it is still in flight, so a step machine reading only
  // `envs.length` treats "not answered yet" as "this drive has none" — and the
  // two failure modes that follows are both silent. A fast pick lands straight
  // on the name step and spawns with `envId: null`, quietly ephemeral in a
  // drive that HAS environments; or the listing arrives while the user is
  // already typing a name, the step recomputes to `'env'`, and the name form is
  // replaced mid-keystroke (unmounting what they wrote). Both
  // are likeliest from a cold cache — opening the palette from a header that
  // never rendered the sidebar's environment rows and so never warmed the key.
  //
  // Waiting is therefore the only honest answer while the question is open. It
  // costs a beat exactly once per drive, and never once the SWR key is warm.
  //
  // `'error'` is the same argument one step further. A FAILED listing also
  // leaves `envs` at `[]`, and unlike loading it never resolves on its own —
  // so without its own step the palette would sail past a question it could
  // not ask and spawn ephemerally into a drive whose environments it simply
  // failed to read. That is the silent-wrong-answer case again, just reached
  // by a different route.
  //
  // `'new-env'` PRE-EMPTS all of them, because it is a question asked ON TOP of
  // whichever step asked it — the target step and the env step both open it,
  // and `newEnvFrom` is what each of them returns to.
  //
  // `'enrollment'` pre-empts even that: it is the one-time code of a local env
  // that was just created, and it is shown wherever the flow is — or is not,
  // since a create can land after the palette closed.
  //
  // So there are two answers. `flowStep` is where the FLOW is; `step` is what
  // is on screen, which is the flow's step unless a code covers it. The two
  // forms that hold typed input (naming a session, creating an environment)
  // are mounted by `flowStep` and only HIDDEN by `step`, so a code shown over
  // them hands them back exactly as they were when it is dismissed.
  //
  const pickedAgent = pick?.kind === 'agent' ? agents.find(({ id }) => id === pick.agentPageId) : undefined;
  const pickedImago = pickedAgent !== undefined && pickedAgent.id === imagoPageId;
  const pickedAssistant = pickedImago || pick?.kind === 'assistant';
  const envs = allEnvs.filter((env) => {
    if (env.substrate !== 'local' || pick?.kind !== 'agent') return true;
    return pickedImago
      ? canSelectAssistantEnvironment(env, userId)
      : pickedAgent?.sandboxEnabled === true;
  });
  const flowStep: 'target' | 'pending' | 'error' | 'env' | 'name' | 'new-env' =
    newEnvFrom !== null
      ? 'new-env'
      : pick === null
        ? 'target'
        : pick.envId !== undefined || pick.useAssistantDefault
          ? 'name'
          : envsLoading
            ? 'pending'
            : envsError != null
              ? envsErrorSkipsStep
                ? 'name'
                : 'error'
              : envs.length > 0
                ? 'env'
                : 'name';
  const step: typeof flowStep | 'enrollment' = enrollment !== null ? 'enrollment' : flowStep;
  const chosenEnv = pick?.envId ? (envs.find((env) => env.id === pick.envId) ?? null) : null;

  // The picked agent's own default env (a PREFERENCE from its Settings
  // screen, set there via PageAgentSettingsTab), when it still exists in this
  // drive's listing. This only ever PRE-HIGHLIGHTS the 'env' step below — it
  // never sets `pick.envId` itself, so "New sandbox" and every other
  // environment stay one arrow-key away, fully overridable. A stale default
  // (the env was deleted after being assigned) simply fails to match here and
  // the list renders in its ordinary order — no error state needed.
  //
  // Failing that, the drive's HOME env (single-sandbox model): it is where the
  // server puts a session nobody chose a place for, so it is what the picker
  // offers first — with "New sandbox" still right below it.
  const agentDefaultEnv = pickedImago ? null : envs.find((env) => env.id === pickedAgent?.defaultEnvId) ?? null;
  // On touch a search waits for a tap, so the on-screen keyboard does not cover the choices.
  const isTouch = useTouchDevice();
  const defaultEnv = agentDefaultEnv ?? envs.find((env) => env.isHome) ?? null;
  /** Free covers Home alone; an environment kept from a paid plan is listed but refused. */
  const needsPro = (env: DriveEnvDTO) => sandboxHomeOnly && !env.isHome;
  const otherEnvs = defaultEnv ? envs.filter((env) => env.id !== defaultEnv.id) : envs;

  return (
    <CommandDialog
      open={open}
      onOpenChange={onOpenChange}
      title={
        step === 'enrollment'
          ? `Enrol ${enrollment?.machineLabel ?? 'your computer'}`
          : step === 'new-env'
          ? 'New environment'
          : step === 'target'
            ? 'New session'
            : step === 'env' || step === 'pending' || step === 'error'
              ? 'Where should it run?'
              : 'Name your session'
      }
      description={
        step === 'enrollment'
          ? 'Run these on the computer to connect it. The code is shown here once; a new one is a menu away if you lose it.'
          : step === 'new-env'
          ? `A persistent machine ${driveName ? `${driveName}'s` : 'this drive’s'} sessions can run inside, sharing one filesystem that survives every session that ends. Name it for what it is for — “dev”, “staging”, “data-import”.`
        : step === 'name'
          ? chosenEnv
            ? `In ${chosenEnv.name} · leave blank to use "${pick?.label ?? 'this session'}"`
            : `Leave blank to use "${pick?.label ?? 'this session'}"`
          : step === 'pending'
            ? 'Checking this drive for environments…'
            : step === 'error'
              ? 'This drive’s environments could not be loaded.'
            : step === 'env'
              ? 'A session in an environment shares that environment’s files, and they stay there when the session ends.'
              : driveName
                ? `Choose an agent to start a session with in ${driveName}`
                : 'Choose an agent to start a session with'
      }
      showCloseButton={false}
      className={step === 'enrollment' ? 'max-w-[560px]' : 'max-w-[420px]'}
    >
      {step === 'enrollment' && enrollment ? (
        <div className="space-y-4 p-4">
          <LocalEnvEnrollmentPanel envName={enrollment.envName} machineLabel={enrollment.machineLabel} enrollment={enrollment.issue} />
          <div className="flex justify-end">
            <button
              type="button"
              className="rounded-md border border-input px-3 py-1.5 text-sm hover:bg-accent"
              onClick={onDismissEnrollment}
            >
              Done
            </button>
          </div>
        </div>
      ) : step === 'new-env' ? null /* rendered below, outside this chain — see there */ : step === 'pending' ? (
        /* Deliberately inert — no input to focus and nothing selectable. The
           question ("where should it run?") is already on screen; only its
           options are missing, so this holds the user's place rather than
           showing them a form that is about to be replaced. */
        <div className="p-4 text-sm text-muted-foreground" role="status">
          Looking for environments in this drive…
        </div>
      ) : step === 'error' ? (
        /* Not a hard block. The user came here to start a session and may
           genuinely want an ephemeral one — but that has to be a CHOICE they
           make knowing the environment list is missing, not a default they
           fall into because a request failed. Retry first, escape hatch
           second, both spelled out. */
        <div className="space-y-3 p-4">
          <p className="text-sm text-muted-foreground">
            We could not check which environments this drive has. Try again
            {sandboxHomeOnly ? '.' : ', or start a session in a new sandbox of its own.'}
          </p>
          <div className="flex items-center gap-2">
            <button
              type="button"
              className="rounded-md border border-input px-3 py-1.5 text-sm hover:bg-accent"
              onClick={onRetryEnvs}
              disabled={spawning}
            >
              Try again
            </button>
            {!sandboxHomeOnly && (
              <button
                type="button"
                className="rounded-md px-3 py-1.5 text-sm text-muted-foreground hover:text-foreground"
                onClick={() => onPickEnv(null)}
                disabled={spawning}
              >
                Use a new sandbox
              </button>
            )}
          </div>
        </div>
      ) : step === 'env' ? (
        <>
          <CommandInput placeholder="Search environments…" autoFocus={!isTouch} />
          <CommandList>
            <CommandGroup>
              {/* Ordering decides cmdk's INITIAL highlight, not just visual
                  position: cmdk (uncontrolled, no `value` prop threaded down
                  from this dialog) highlights the first rendered, non-disabled
                  item on mount — so the configured default, when there is
                  one, must render BEFORE "New sandbox" or the advertised
                  preselection is cosmetic and Enter still picks ephemeral
                  (review — chatgpt-codex-connector, PR #2513). With no
                  default, "New sandbox" leads exactly as before: it is what
                  every session was before environments existed and what most
                  still should be. */}
              {pickedAssistant && (
                <CommandItem value="assistant-environment-default" disabled={spawning} onSelect={onPickAssistantDefault}>
                  <Boxes className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                  <span className="truncate">Use assistant default</span>
                </CommandItem>
              )}
              {defaultEnv && (
                <CommandItem
                  key={defaultEnv.id}
                  value={`${defaultEnv.id}-in ${defaultEnv.name}`}
                  disabled={spawning || needsPro(defaultEnv)}
                  onSelect={() => onPickEnv(defaultEnv.id)}
                >
                  <Boxes className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                  <span className="truncate">in {defaultEnv.name}</span>
                  {needsPro(defaultEnv)
                    ? <span className="ml-auto shrink-0 text-xs text-muted-foreground">Pro</span>
                    : !pickedAssistant && <span className="ml-auto shrink-0 text-xs text-muted-foreground">Default</span>}
                </CommandItem>
              )}
              <CommandItem
                value="ephemeral-New sandbox"
                disabled={spawning || sandboxHomeOnly}
                onSelect={() => onPickEnv(null)}
              >
                <Zap className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                <span className="truncate">New sandbox</span>
                <span className="ml-auto shrink-0 text-xs text-muted-foreground">{sandboxHomeOnly ? 'Pro' : 'Ephemeral'}</span>
              </CommandItem>
              {otherEnvs.map((env) => (
                <CommandItem
                  key={env.id}
                  value={`${env.id}-in ${env.name}`}
                  disabled={spawning || needsPro(env)}
                  onSelect={() => onPickEnv(env.id)}
                >
                  {/* A LOCAL env is somebody's computer, and says so. */}
                  {env.substrate === 'local' ? (
                    <Laptop className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                  ) : (
                    <Boxes className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                  )}
                  <span className="truncate">in {env.name}</span>
                  {env.substrate === 'local' && env.label !== env.name && (
                    <span className="ml-auto shrink-0 truncate text-xs text-muted-foreground">on {env.label}</span>
                  )}
                  {needsPro(env) && <span className="ml-auto shrink-0 text-xs text-muted-foreground">Pro</span>}
                </CommandItem>
              ))}
            </CommandGroup>
            {/* Creating one is an answer to the question this step is asking —
                the new environment becomes the pick and the flow goes on to
                naming. Only shown to someone who may create one; a member sees
                the environments they can use and nothing they cannot do. */}
            {canCreateEnv && (
              <>
                <CommandSeparator />
                <CommandGroup>
                  {canCreateLocalEnv && (
                    <CommandItem value="connect-computer-Connect this computer" disabled={spawning || newEnvNeedsPro} onSelect={onConnectComputer}>
                      <Laptop className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                      <span className="truncate">Connect this computer</span>
                      {newEnvNeedsPro && <span className="ml-auto shrink-0 text-xs text-muted-foreground">Pro</span>}
                    </CommandItem>
                  )}
                  <CommandItem
                    value="new-environment-New environment"
                    disabled={spawning || newEnvNeedsPro}
                    onSelect={() => onStartNewEnv('env')}
                  >
                    <Plus className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                    <span className="truncate">New environment…</span>
                    {newEnvNeedsPro && <span className="ml-auto shrink-0 text-xs text-muted-foreground">Pro</span>}
                  </CommandItem>
                </CommandGroup>
              </>
            )}
          </CommandList>
        </>
      ) : step === 'name' ? null /* rendered below, outside this chain — see there */ : targetsLoading ? (
        <div className="p-4 text-sm text-muted-foreground" role="status" aria-label="Loading session options">
          Loading session options…
        </div>
      ) : (
        <>
          <CommandInput placeholder="Search agents…" autoFocus={!isTouch} />
          <CommandList>
            <CommandGroup>
              {!listsImagoPage && <CommandItem
                value="assistant-Imago"
                disabled={spawning}
                onSelect={() => onPickTarget({ kind: 'assistant', agentPageId: null, label: 'Imago' })}
              >
                <ImagoOrb size="glyph" className="size-4" />
                <span className="truncate">Imago</span>
              </CommandItem>}
              {agents.map((agent) => (
                <CommandItem
                  key={agent.id}
                  value={`${agent.id}-${agent.title ?? 'Agent'}`}
                  disabled={spawning}
                  onSelect={() => onPickTarget({ kind: 'agent', agentPageId: agent.id, label: workspaceLabelOf(agent, { isOwnImago: agent.id === imagoPageId, inOwnHome }) })}
                >
                  <AgentOrb agentId={agent.id} size="glyph" className="size-4" />
                  <span className="truncate">{agent.title ?? 'Agent'}</span>
                </CommandItem>
              ))}
              <CommandItem
                value="shell-Shell"
                disabled={spawning}
                onSelect={() => {
                  if (!canRunSandbox) {
                    // Capability-neutral: `canRunSandbox` folds several denial
                    // causes (payer tier, the requester's drive role, the
                    // deployment kill switch) into one boolean, and "upgrade
                    // to Pro" is wrong advice for all but the tier case
                    // (codex round 9, same class as the PanePicker tooltip).
                    toast.error('Sandbox terminals aren\'t available here', {
                      description: 'They need your Home environment, or a Pro-plan workspace with edit access.',
                    });
                    return;
                  }
                  onPickTarget({ kind: 'shell', agentPageId: null, label: 'Shell' });
                }}
              >
                <SquareTerminal className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                <span className="truncate">Shell</span>
                {!canRunSandbox && (
                  <span className="ml-auto shrink-0 text-xs text-muted-foreground">Unavailable</span>
                )}
              </CommandItem>
            </CommandGroup>
            {/* Its own group, below a separator, because it does not belong to
                the list above it: everything there is something to start a
                session WITH, and this is infrastructure to start sessions IN.
                It replaced an icon button in the sidebar — a named row in the
                selector that already offers environments is where the act
                belongs, and it is reachable here even in a drive that has none
                (where the env step never appears). */}
            {canCreateEnv && (
              <>
                <CommandSeparator />
                <CommandGroup>
                  {canCreateLocalEnv && (
                    <CommandItem value="connect-computer-Connect this computer" disabled={spawning || newEnvNeedsPro} onSelect={onConnectComputer}>
                      <Laptop className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                      <span className="truncate">Connect this computer</span>
                      {newEnvNeedsPro && <span className="ml-auto shrink-0 text-xs text-muted-foreground">Pro</span>}
                    </CommandItem>
                  )}
                  <CommandItem
                    value="new-environment-New environment"
                    disabled={spawning || newEnvNeedsPro}
                    onSelect={() => onStartNewEnv('target')}
                  >
                    <Boxes className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                    <span className="truncate">New environment</span>
                    <span className="ml-auto shrink-0 text-xs text-muted-foreground">{newEnvNeedsPro ? 'Pro' : 'Setup'}</span>
                  </CommandItem>
                </CommandGroup>
              </>
            )}
          </CommandList>
        </>
      )}
      {/* The create form lives IN the palette rather than in a dialog over it:
          this is one continuous keyboard flow, and a second Radix layer would
          put two focus traps on screen at once. Cancel returns to whichever
          step asked.

          Both forms below are mounted for as long as the FLOW is on their
          step (`flowStep`), not only while it is the step on screen: a late
          local create's code (`'enrollment'`) can cover either, and when that
          code is dismissed the form must come back exactly as it was — what
          was typed, the substrate and policy choices, a still-in-flight
          request's disabled button. Hidden meanwhile, never unmounted; a
          genuinely new arrival at the step is what mounts a fresh one. */}
      {flowStep === 'new-env' && (
        <div hidden={step !== 'new-env'}>
          <NewEnvironmentForm canCreateLocalEnv={canCreateLocalEnv} onCreate={onCreateEnv} onCancel={onCancelNewEnv} />
        </div>
      )}
      {flowStep === 'name' && (
        <div hidden={step !== 'name'}>
          <SessionNameForm placeholder={pick?.label ?? 'Session'} spawning={spawning} defaultUnavailable={defaultUnavailable} onSubmit={onSubmitName} />
        </div>
      )}
    </CommandDialog>
  );
}

/**
 * The palette's "New environment" step: a name, and — when the deployment
 * offers it — where it runs.
 *
 * Its own component so that EVERY OPENING STARTS FROM A FRESH MOUNT. Its state
 * used to live in the palette and was reset by an effect when the step opened;
 * an effect runs after paint, so each opening first showed whatever the last
 * one had left (a typed name, "This computer" still chosen at another access
 * level) and then snapped to the defaults. Mounted fresh, the first frame is
 * already the right one: blank name, Cloud chosen, Ask me.
 *
 * Mounting fresh also retires what that reset effect existed for: a create
 * still in flight when this step was abandoned settles against an instance
 * that is gone, so it can never re-enable (or wedge) the form of the next one.
 *
 * It stays mounted across a refused create (`onCreate` resolving while the step
 * is still on screen — a name already taken), which keeps what was typed, and
 * across a late enrollment code shown over it (the palette hides it then
 * rather than unmounting it).
 */
function NewEnvironmentForm({
  canCreateLocalEnv: localEnvsEnabled,
  onCreate,
  onCancel,
}: {
  /** Whether "This computer" is offered by the deployment. */
  canCreateLocalEnv: boolean;
  onCreate: (input: NewEnvironmentInput) => Promise<void>;
  onCancel: () => void;
}) {
  const [canCreateLocalEnv] = useState(localEnvsEnabled);
  const [envName, setEnvName] = useState('');
  // Cloud is the default every time; nothing remembers "local". A local env
  // has ONE name: it is sent as the machine's label too, because to the person
  // they are the same thing and asking twice read as two different questions.
  const [envSubstrate, setEnvSubstrate] = useState<'sprite' | 'local'>('sprite');
  // The ACCESS LEVEL for a local env (LEN-7): ONE setting for what an agent
  // may do on the machine without asking, written at create and changed later
  // on the computer's row. Ask me is the default; Full access is confirmed
  // once by the shared choice, with the warning every surface shows.
  const [accessLevel, setAccessLevel] = useState<AccessLevel>(DEFAULT_ACCESS_LEVEL);
  const [creatingEnv, setCreatingEnv] = useState(false);
  const formId = useId();

  // The repo rule for a surface holding text the user typed: a background
  // revalidation or an auth refresh landing mid-type must not tear down what
  // someone is halfway through naming. Active for exactly as long as the form
  // is on screen.
  useEditingSession(`spawn-new-env-${formId}`, true, 'form', { componentName: 'NewEnvironmentForm' });

  const local = canCreateLocalEnv && envSubstrate === 'local';

  return (
    /* The create form lives IN the palette rather than in a dialog over it:
       this is one continuous keyboard flow, and a second Radix layer would put
       two focus traps on screen at once. Cancel returns to whichever step
       asked. */
    <form
      className="space-y-3 p-3"
      onSubmit={(event) => {
        event.preventDefault();
        const trimmed = envName.trim();
        if (!trimmed || creatingEnv) return;
        setCreatingEnv(true);
        void onCreate(
          local ? { name: trimmed, substrate: 'local', label: trimmed, accessLevel } : { name: trimmed, substrate: 'sprite' },
        ).finally(() => setCreatingEnv(false));
      }}
    >
      <input
        autoFocus
        aria-label="Environment name"
        value={envName}
        onChange={(event) => setEnvName(event.target.value)}
        // The name doubles as a local env's machine label, so it must fit both.
        maxLength={Math.min(MAX_DRIVE_ENV_NAME_LENGTH, MAX_DRIVE_ENV_LABEL_LENGTH)}
        placeholder={local ? 'my-laptop' : 'dev'}
        disabled={creatingEnv}
        className="flex h-10 w-full rounded-md border border-input bg-transparent px-3 py-2 text-sm outline-hidden placeholder:text-muted-foreground disabled:cursor-not-allowed disabled:opacity-50"
      />
      {/* The substrate ([D-3]): a machine is a KIND of environment, chosen
          here, not a second concept with its own flow. Rendered only when the
          deployment offers it. Native radios, so the choice is keyboard-native
          inside the palette's focus trap. */}
      {canCreateLocalEnv && (
        <fieldset className="space-y-1.5" disabled={creatingEnv}>
          <legend className="text-xs font-medium text-muted-foreground">Runs on</legend>
          <label className="flex items-start gap-2 text-sm">
            <input
              type="radio"
              name={`${formId}-substrate`}
              aria-label="Cloud sandbox"
              className="mt-1"
              checked={envSubstrate === 'sprite'}
              onChange={() => setEnvSubstrate('sprite')}
            />
            <span>
              <span className="font-medium">Cloud sandbox</span>
              <span className="block text-xs text-muted-foreground">A machine PageSpace runs for this drive.</span>
            </span>
          </label>
          <details open={envSubstrate === 'local' ? true : undefined}>
            <summary className="cursor-pointer text-sm text-muted-foreground">Advanced setup</summary>
            <label className="flex items-start gap-2 pt-2 text-sm">
              <input
                type="radio"
                name={`${formId}-substrate`}
                aria-label="This computer"
                className="mt-1"
                checked={envSubstrate === 'local'}
                onChange={() => setEnvSubstrate('local')}
              />
              <span>
                <span className="font-medium">This computer</span>
                <span className="block text-xs text-muted-foreground">
                  Your own machine, enrolled with the PageSpace CLI. You will be shown a one-time code next.
                </span>
              </span>
            </label>
            {envSubstrate === 'local' && (
              /* The computer's ACCESS LEVEL (LEN-7) — the same choice the Desktop consent
                 dialog and the settings row offer, written once in the shared library: three
                 levels with Ask me selected, and Full access confirmed once with the warning
                 every surface shows. The per-operation checkboxes that used to stand here
                 became a server policy the server no longer accepts. */
              <div className="space-y-1.5 pt-1">
                <div className="text-xs font-medium text-muted-foreground">What PageSpace can do on this computer without asking you</div>
                <div className="flex flex-wrap items-center gap-2">
                  <AccessLevelChoice id="new-env" label="this computer" accessLevel={accessLevel} disabled={creatingEnv} ariaLabel="Access level" onChange={setAccessLevel} />
                </div>
                <p className="text-xs text-muted-foreground">
                  Whatever runs does so as you, on this computer, with no sandbox around it: it can reach any file you can, and any credential in your home directory.
                </p>
              </div>
            )}
          </details>
        </fieldset>
      )}
      <div className="flex items-center gap-2">
        <button
          type="submit"
          className="rounded-md border border-input px-3 py-1.5 text-sm hover:bg-accent disabled:cursor-not-allowed disabled:opacity-50"
          disabled={creatingEnv || envName.trim().length === 0}
        >
          {creatingEnv ? 'Creating…' : 'Create environment'}
        </button>
        <button
          type="button"
          className="rounded-md px-3 py-1.5 text-sm text-muted-foreground hover:text-foreground"
          onClick={onCancel}
          disabled={creatingEnv}
        >
          Cancel
        </button>
      </div>
    </form>
  );
}

/**
 * The palette's last step: name the session. Its own component for the same
 * reason as `NewEnvironmentForm` — every naming step is a fresh mount, so it is
 * blank on its first frame. Reset by an effect, it showed the previous spawn's
 * name for a frame first (most visibly from the Assistant "+", which opens
 * straight onto this step). Like that form, it is hidden rather than unmounted
 * while a late enrollment code covers it.
 */
function SessionNameForm({
  placeholder,
  spawning,
  defaultUnavailable,
  onSubmit,
}: {
  /** The default a blank submit uses; see {@link SpawnPick.label}. */
  placeholder: string;
  spawning: boolean;
  defaultUnavailable?: boolean;
  onSubmit: (name: string, useHomeForSession?: boolean) => void;
}) {
  const [name, setName] = useState('');
  return (
    <form
      className="p-3"
      onSubmit={(event) => {
        event.preventDefault();
        onSubmit(name);
      }}
    >
      {defaultUnavailable && (
        <div className="mb-3 space-y-2">
          <p role="alert" className="text-sm text-destructive">Your default environment is unavailable.</p>
          <button type="button" className="rounded-md border border-input px-3 py-1.5 text-sm hover:bg-accent"
            disabled={spawning} onClick={() => onSubmit(name, true)}>
            Use Home for this session
          </button>
        </div>
      )}
      <input
        autoFocus
        aria-label="Session name"
        value={name}
        onChange={(event) => setName(event.target.value)}
        onKeyDown={(event) => {
          if (event.key !== 'Enter') return;
          event.preventDefault();
          onSubmit(name);
        }}
        placeholder={placeholder}
        disabled={spawning}
        className="flex h-10 w-full rounded-md border border-input bg-transparent px-3 py-2 text-sm outline-hidden placeholder:text-muted-foreground disabled:cursor-not-allowed disabled:opacity-50"
      />
    </form>
  );
}
