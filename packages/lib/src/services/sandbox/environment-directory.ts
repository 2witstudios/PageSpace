/**
 * The environment DIRECTORY — what `list_environments` answers (leaf B), built
 * as a pure function so the wording and the shape are testable without IO.
 *
 * **This exists so the model never has to invent an id.** In July an OPTIONAL
 * free-text `target` was added to the code-execution tools and removed two days
 * later (`cf576fbc1`): the model habitually supplied a plausible invented value
 * (`branch: "main"`) and every call was refused. The fix is not to drop
 * addressing but to make the value one a model CANNOT invent — an opaque id
 * copied from this list, where a guess simply does not exist and fails closed.
 * The wording below is therefore part of the mechanism, not documentation
 * around it: every answer tells the model to copy an id and never to construct
 * one.
 *
 * **Two substrates, two ways in.** A CLOUD environment is listed when the
 * person can already run code in its drive — the drive permission is the whole
 * of it, with nothing to opt in to, because a cloud env has no owner to opt in.
 * A LOCAL machine is listed when its owner has switched it on. The rows look
 * identical to the model on purpose: it addresses by id either way.
 *
 * **The conversation's own sandbox is a row like any other.** It is listed
 * first, addressed by the conversation's own id, and named plainly — so there
 * is no implicit path a model can take while believing it is somewhere else.
 * The conversation id is the address the runtime already resolves a session
 * through, it always exists, and a model cannot invent someone else's.
 *
 * **An empty list is never returned as an empty list.** A model handed `[]`
 * with a mandatory id to fill has every incentive to make one up, so the answer
 * says in words that there is nothing to copy.
 */

import { z } from 'zod';
import { isCuid } from '@paralleldrive/cuid2';

/**
 * What a badly-SHAPED environment id is told. Same instruction as every other
 * refusal: copy an id, never construct one.
 */
export const ENVIRONMENT_ID_SHAPE_MESSAGE =
  'environmentId must be an id copied from list_environments, not a name, a path, a branch or any other description. Call list_environments and copy an id from its output exactly.';

/**
 * An environment ADDRESS at the zod boundary (leaf C).
 *
 * Constrained to the opaque id SHAPE rather than accepting free text, because
 * free text is exactly what July's removed `target` accepted and exactly what
 * the model filled with a plausible invention (`branch: "main"`). Every id this
 * system can legitimately produce is a cuid2 — a `drive_envs.id` or a
 * conversation id — so anything else is refused before a lookup, and the
 * message says what to do instead.
 *
 * **The length floor is the load-bearing half.** `isCuid` is a loose
 * heuristic — it accepts any lowercase alphanumeric string of 2 to 32
 * characters — so on its own it would accept `main`, `staging` and `prod`,
 * which are precisely the values July's post-mortem saw the model invent.
 * Every id this system mints is a 24-character cuid2, so requiring at least
 * 20 characters rejects every plausible invention while accepting every real
 * id.
 *
 * The shape check is necessary and never sufficient: a well-shaped id that
 * names nothing the caller may reach is still refused, by `decideEnvReach`, and
 * with the SAME sentence.
 */
export const MIN_ENVIRONMENT_ID_LENGTH = 20;
export const MAX_ENVIRONMENT_ID_LENGTH = 32;

export const environmentIdSchema = z
  .string()
  .min(MIN_ENVIRONMENT_ID_LENGTH, ENVIRONMENT_ID_SHAPE_MESSAGE)
  .max(MAX_ENVIRONMENT_ID_LENGTH, ENVIRONMENT_ID_SHAPE_MESSAGE)
  .refine(isCuid, { message: ENVIRONMENT_ID_SHAPE_MESSAGE });

/** One addressable environment as the model sees it. */
export interface EnvironmentListing {
  /**
   * The OPAQUE address — a `drive_envs.id`, or the conversation's own id for
   * its own sandbox. Copied, never constructed.
   */
  readonly id: string;
  /** What to call it when speaking to the person. A label, never an address. */
  readonly label: string;
  /** What runs it: `sprite` (PageSpace's cloud) or `local` (the person's own machine). */
  readonly substrate: 'sprite' | 'local';
  /** The drive that owns it; `null` for a global-assistant conversation's own sandbox, which belongs to no drive. */
  readonly driveId: string | null;
  /** `conversation` = this conversation's own sandbox; `environment` = a persistent environment named by its owner. */
  readonly kind: 'conversation' | 'environment';
}

export interface EnvironmentDirectory {
  readonly environments: readonly EnvironmentListing[];
  /** Said in words, always — see the module doc on why an empty list is not an answer. */
  readonly notice: string;
}

/** The sentence every directory ends with. The anti-invention instruction, in one place. */
export const COPY_THE_ID_NOTICE =
  'Omit environmentId for the conversation’s machine, or pass an explicit id on bash, writeFile, readFile, editFile and spawn_shell. Copy it exactly from this list — never construct, shorten or guess an id, and never reuse an id from an earlier conversation.';

/**
 * What the caller is told when nothing but their own sandbox is reachable.
 *
 * It names BOTH reasons, because the two substrates become reachable in
 * different ways and a person reading it back needs to know which lever is
 * theirs: a cloud environment appears when they can run code in its drive
 * (nothing to switch on), a local machine when its owner switches it on.
 */
export const NO_VISIBLE_ENVIRONMENTS_NOTICE =
  "You have no other environments available: there is no cloud environment in a drive you can run code in, and no computer of your own switched on for your assistant. The only place you can run anything is this conversation's own sandbox, listed above.";

/**
 * The persistent environment this conversation's SESSION is bound to, when it
 * is bound to one.
 *
 * A session spawned "in" an environment runs its own sandbox THERE: the
 * conversation-id address routes through the session row's `envId` to that
 * environment's machine (`ensureAgentSessionSandbox` → `ensureDriveEnvSandbox`),
 * which for a LOCAL env is the person's own computer. Without this the own row
 * claimed to be a cloud sandbox and the model was told it had no computer of
 * its own — while every command it ran landed on exactly that computer.
 */
export interface SessionEnvironment {
  /** The `drive_envs.id` the session is bound to. Never the address — the conversation id stays the address. */
  readonly envId: string;
  /** The environment's name, as its owner gave it. */
  readonly name: string;
  readonly substrate: 'sprite' | 'local';
  /** A LOCAL env's machine label; `null` for a cloud env. */
  readonly machineLabel: string | null;
}

/**
 * What the conversation's own sandbox is called when its session is bound to
 * an environment — said so the model (and the person it reports to) knows
 * WHERE the own address runs, not just that it is "its own".
 */
export function sessionEnvironmentLabel(env: SessionEnvironment): string {
  if (env.substrate === 'local') {
    const machine = env.machineLabel !== null && env.machineLabel !== env.name ? ` (${env.machineLabel})` : '';
    return `This session's environment "${env.name}": the person's own computer${machine}`;
  }
  return `This session's environment "${env.name}" (cloud sandbox)`;
}

/** Said instead of the no-computer notice when the session itself already runs on the person's computer. */
export const SESSION_ON_LOCAL_MACHINE_NOTICE =
  "This conversation's own id runs on the person's own computer — the local environment this session was started in. There are no other environments available.";

export interface EnvironmentDirectoryInput {
  /** This conversation's own sandbox — always present, always first. */
  readonly ownAvailable?: boolean;
  readonly conversation: { readonly id: string; readonly driveId: string | null };
  /** The environment the conversation's session is bound to, if any — it is what the own row runs on. */
  readonly sessionEnvironment?: SessionEnvironment | null;
  /** The persistent environments the caller may reach, already filtered for access AND visibility by the store. */
  readonly environments: readonly {
    readonly id: string;
    readonly label: string;
    readonly substrate: 'sprite' | 'local';
    readonly driveId: string;
  }[];
}

/** The conversation's own sandbox, named so a model reads it as a place rather than a fallback. */
export const OWN_SANDBOX_LABEL = "This conversation's own sandbox";

export function buildEnvironmentDirectory(input: EnvironmentDirectoryInput): EnvironmentDirectory {
  const bound = input.sessionEnvironment ?? null;
  const own: EnvironmentListing = {
    id: input.conversation.id,
    label: bound === null ? OWN_SANDBOX_LABEL : sessionEnvironmentLabel(bound),
    substrate: bound === null ? 'sprite' : bound.substrate,
    driveId: input.conversation.driveId,
    kind: 'conversation',
  };
  const named: EnvironmentListing[] = input.environments
    // The bound environment IS the own row. Listing it a second time under its
    // drive-env id would hand the model two addresses for one machine, and the
    // second one spawns a SEPARATE session there (`ensureEnvironmentSession`).
    .filter((env) => bound === null || env.id !== bound.envId)
    .map((env) => ({
      id: env.id,
      label: env.label,
      substrate: env.substrate,
      driveId: env.driveId,
      kind: 'environment',
    }));
  const emptyNotice = bound?.substrate === 'local' ? SESSION_ON_LOCAL_MACHINE_NOTICE : NO_VISIBLE_ENVIRONMENTS_NOTICE;
  const notice = named.length === 0 ? `${emptyNotice} ${COPY_THE_ID_NOTICE}` : COPY_THE_ID_NOTICE;
  if (input.ownAvailable === false) {
    return {
      environments: named,
      notice: 'The machine bound to this conversation is unavailable. Its binding remains in place. Use an explicit listed id for an alternate environment.',
    };
  }
  return { environments: [own, ...named], notice };
}
