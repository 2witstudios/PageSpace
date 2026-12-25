import type * as Sentry from '@sentry/nextjs';

type Replay = Pick<ReturnType<typeof Sentry.replayIntegration>, 'start' | 'startBuffering' | 'stop'>;

/**
 * Session replay whose code is fetched only when the gate asks for it, which it does only once
 * recording is allowed. `load` answers with the way to install it. If recording is stopped before
 * the code arrives, it is never installed; if the fetch fails, the next start tries again.
 */
export function lateReplay(load: () => Promise<() => Replay>): Replay {
  let replay: Replay | null = null;
  let wanted = false;
  let loading = false;

  const begin = (resume: (installed: Replay) => void): void => {
    wanted = true;
    if (replay !== null) return resume(replay);
    if (loading) return;
    loading = true;
    // Installing it starts it: Sentry samples once, by itself.
    load()
      .then((install) => { if (wanted) replay = install(); }, () => undefined)
      .finally(() => { loading = false; });
  };

  begin(() => undefined);
  return {
    start: () => begin((installed) => installed.start()),
    startBuffering: () => begin((installed) => installed.startBuffering()),
    stop: () => {
      wanted = false;
      return replay?.stop() ?? Promise.resolve();
    },
  };
}
