/**
 * How the browser worker gets into an agent's Sprite, and how to tell it is
 * already there — pure. The install is paid once per Sprite: Chromium and
 * its system libraries take about a minute (G6a probe #3, 2026-11-29), so it
 * runs detached and is polled, never inside one long exec (the SDK's
 * connection does not survive that long). Everything lives under a directory
 * named by `version` — a digest of the worker bundle and the Playwright
 * version — and the install recipe, so a new release or recipe installs
 * beside the old one instead of trusting it, and `ready` exists only once
 * every step succeeded.
 *
 * Nothing secret is in the plan: the bundle is the worker's code, and the
 * session's keys reach the worker through its service environment.
 */
export const SPRITE_WORKER_HOME = '/home/sprite/.pagespace-browser';

export type SpriteWorkerInstallPlan = {
  readonly dir: string;
  /** The worker bundle's path; web writes the bundle here before `start`. */
  readonly entry: string;
  /** Creates `dir`; run before the bundle is written into it. */
  readonly prepare: string;
  /** Prints `ready` when this version is installed, `missing` otherwise. */
  readonly check: string;
  /** Starts the install detached (or finds one running) and returns at once. */
  readonly start: string;
  /** Prints `pending`, or the install's exit code once it has finished. */
  readonly poll: string;
  /** The tail of the install log, for a failure's diagnosis. */
  readonly log: string;
  /** Where the worker keeps its profiles; wiped whenever a worker starts. */
  readonly profileRoot: string;
  /** Holds the session id of a worker that ended itself; while it names the service's session, no browser starts. */
  readonly endedMarker: string;
  /** Touched by the worker on every accepted instruction. */
  readonly heartbeat: string;
};

const PLAYWRIGHT_INSTALL_PLATFORM = 'ubuntu24.04-x64';
const STALE_INSTALL_LOCK_MINUTES = 15;
/** Bump when the install steps change, so Sprites installed the old way install again. */
const INSTALL_RECIPE = 2;
const VERSION = /^[a-f0-9]{16,64}$/;
const PLAYWRIGHT_VERSION = /^\d+\.\d+\.\d+(-[A-Za-z0-9.-]+)?$/;

export const planSpriteWorkerInstall = ({ version, playwrightVersion }: { readonly version: string; readonly playwrightVersion: string }): SpriteWorkerInstallPlan => {
  // Both values are interpolated into shell: accept only their known shapes.
  if (!VERSION.test(version)) throw new Error('worker version must be a hex digest');
  if (!PLAYWRIGHT_VERSION.test(playwrightVersion)) throw new Error('playwright version must be a semver');
  const dir = `${SPRITE_WORKER_HOME}/${version}-r${INSTALL_RECIPE}`;
  const steps = [
    `cd ${dir}`,
    'npm init -y > /dev/null',
    `npm install --no-audit --no-fund --omit=dev playwright-core@${playwrightVersion}`,
    // Sprites run a newer Ubuntu than Playwright's dependency tables know
    // (26.04 against 1.60): install the libraries and browser build of the
    // newest release it does know. Only the install needs this; the browser
    // it downloads launches as is (G6a probe #5).
    `PLAYWRIGHT_HOST_PLATFORM_OVERRIDE=${PLAYWRIGHT_INSTALL_PLATFORM} ./node_modules/.bin/playwright-core install --with-deps chromium`,
    `touch ${dir}/ready`,
  ].join(' && ');
  return {
    dir,
    entry: `${dir}/worker.mjs`,
    prepare: `mkdir -p ${dir} ${SPRITE_WORKER_HOME}/profiles`,
    check: `test -f ${dir}/ready && echo ready || echo missing`,
    // One install at a time per Sprite: `mkdir` is the lock (atomic), taken
    // here and released by the install when it finishes. A lock older than
    // the longest install is a crashed one and is broken. A caller that finds
    // the lock held prints `running` and polls the install already under way.
    start: [
      `find ${dir}/.installing -maxdepth 0 -mmin +${STALE_INSTALL_LOCK_MINUTES} -exec rmdir {} \\; 2>/dev/null`,
      `if mkdir ${dir}/.installing 2>/dev/null; then rm -f ${dir}/install.done && (nohup bash -c '(${steps}) > ${dir}/install.log 2>&1; echo $? > ${dir}/install.done; rmdir ${dir}/.installing' > /dev/null 2>&1 &) && echo started; else echo running; fi`,
    ].join('; '),
    poll: `cat ${dir}/install.done 2>/dev/null || echo pending`,
    log: `tail -c 2000 ${dir}/install.log 2>/dev/null`,
    profileRoot: `${SPRITE_WORKER_HOME}/profiles`,
    endedMarker: `${SPRITE_WORKER_HOME}/worker-ended`,
    heartbeat: `${SPRITE_WORKER_HOME}/heartbeat`,
  };
};

/**
 * A slot's lease file and the scripts that read and change it. The lease is
 * `own <session> <epoch ms>` or `drain <session> <epoch ms>`, or absent when
 * the slot is free. It changes only by compare-and-set under `flock`, so of
 * two web instances acting on one slot exactly one wins, and nobody evicts,
 * starts or stops a worker without holding the lease.
 */
export const SPRITE_SLOT_LEASE = `${SPRITE_WORKER_HOME}/lease`;
const LEASE_VALUE = /^((own|drain) [A-Za-z0-9_-]{1,128} \d{1,16})?$/;

export type SpriteSlotLeaseValue = { readonly state: 'own' | 'drain'; readonly sessionId: string; readonly takenAt: number };

export const formatSlotLease = ({ state, sessionId, takenAt }: SpriteSlotLeaseValue): string => {
  const value = `${state} ${sessionId} ${Math.floor(takenAt)}`;
  if (!LEASE_VALUE.test(value)) throw new Error('lease must name a valid session id');
  return value;
};

/** The lease a read returned, or `null` for a free slot or anything unreadable (treated as free only by the CAS that expects it verbatim). */
export const parseSlotLease = (raw: string): SpriteSlotLeaseValue | null => {
  const match = /^(own|drain) ([A-Za-z0-9_-]{1,128}) (\d{1,16})$/.exec(raw.trim());
  return match === null ? null : { state: match[1] as 'own' | 'drain', sessionId: match[2]!, takenAt: Number(match[3]) };
};

/**
 * Prints three lines: `lease=<lease>` (nothing after `=` when free),
 * `ended=<session>` (the session a worker ended itself for, or nothing), and
 * `quiet=<seconds>` since the last accepted instruction or the lease was
 * taken, whichever is later, measured on the Sprite's own clock.
 */
export const planReadSlot = (plan: Pick<SpriteWorkerInstallPlan, 'endedMarker' | 'heartbeat'>): string =>
  [
    `printf 'lease=%s\\n' "$(cat ${SPRITE_SLOT_LEASE} 2>/dev/null)"`,
    `printf 'ended=%s\\n' "$(cat ${plan.endedMarker} 2>/dev/null)"`,
    `last=$(stat -c %Y ${plan.heartbeat} ${SPRITE_SLOT_LEASE} 2>/dev/null | sort -n | tail -1)`,
    `printf 'quiet=%s\\n' "$(( $(date +%s) - \${last:-0} ))"`,
  ].join('; ');

/**
 * Replaces the lease with `next` (empty frees the slot) only if it still
 * reads `expected` — and, given `quietAtLeastSeconds`, only if the session
 * has still been quiet that long, checked under the same lock, so a reaper
 * never drains a session that was instructed after it looked. Prints `won`
 * or `lost`.
 */
export const planSwapSlotLease = (
  expected: string,
  next: string,
  { quietAtLeastSeconds, heartbeat }: { readonly quietAtLeastSeconds?: number; readonly heartbeat?: string } = {},
): string => {
  if (!LEASE_VALUE.test(expected) || !LEASE_VALUE.test(next)) throw new Error('lease values must be well formed');
  if (quietAtLeastSeconds !== undefined && (!Number.isInteger(quietAtLeastSeconds) || quietAtLeastSeconds < 0 || heartbeat === undefined)) {
    throw new Error('a quiet guard needs a whole number of seconds and the heartbeat file');
  }
  const write = next === '' ? `rm -f ${SPRITE_SLOT_LEASE}` : `printf '%s' "${next}" > ${SPRITE_SLOT_LEASE}.tmp && mv ${SPRITE_SLOT_LEASE}.tmp ${SPRITE_SLOT_LEASE}`;
  const quiet =
    quietAtLeastSeconds === undefined
      ? ''
      : ` && [ $(( $(date +%s) - $(stat -c %Y ${heartbeat} ${SPRITE_SLOT_LEASE} 2>/dev/null | sort -n | tail -1) )) -ge ${quietAtLeastSeconds} ]`;
  return [
    `mkdir -p ${SPRITE_WORKER_HOME}`,
    `exec 9>>${SPRITE_WORKER_HOME}/.lease.lock`,
    'flock -w 10 9',
    `cur=$(cat ${SPRITE_SLOT_LEASE} 2>/dev/null || true)`,
    `if [ "$cur" = "${expected}" ]${quiet}; then ${write} && echo won; else echo lost; fi`,
  ].join(' && ');
};

/**
 * Kills any browser still using the profile root and empties it. The
 * worker's own SIGTERM cleanup can be cut short by the platform (probe #6),
 * and a kept Sprite may then sit paused for days with a logged-in profile.
 * `[u]` keeps the pattern from matching this command's own shell.
 */
export const planWipeProfiles = (plan: Pick<SpriteWorkerInstallPlan, 'profileRoot'>): string =>
  `pkill -KILL -f '[u]ser-data-dir=${plan.profileRoot}/' ; rm -rf -- ${plan.profileRoot} && mkdir -p -m 700 ${plan.profileRoot}`;
