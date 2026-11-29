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
  /** Starts the install detached and returns at once. */
  readonly start: string;
  /** Prints `pending`, or the install's exit code once it has finished. */
  readonly poll: string;
  /** The tail of the install log, for a failure's diagnosis. */
  readonly log: string;
  /** Where the worker keeps its profiles; wiped whenever a worker starts. */
  readonly profileRoot: string;
  /** Written by a worker that ended itself; while it exists the service starts no browser. */
  readonly endedMarker: string;
};

const PLAYWRIGHT_INSTALL_PLATFORM = 'ubuntu24.04-x64';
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
    start: `rm -f ${dir}/install.done && (nohup bash -c '(${steps}) > ${dir}/install.log 2>&1; echo $? > ${dir}/install.done' > /dev/null 2>&1 &) && echo started`,
    poll: `cat ${dir}/install.done 2>/dev/null || echo pending`,
    log: `tail -c 2000 ${dir}/install.log 2>/dev/null`,
    profileRoot: `${SPRITE_WORKER_HOME}/profiles`,
    endedMarker: `${SPRITE_WORKER_HOME}/worker-ended`,
  };
};
