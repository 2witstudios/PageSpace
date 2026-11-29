/**
 * The worker process entry point, as a substrate starts it:
 * `node standalone-browser-worker.js`, configured only through the
 * `BROWSER_*` environment (`parse-worker-env.ts`). It prints one JSON line,
 * `{"listening":"http://host:port"}`, once it serves, and closes the browser
 * and removes the profile on SIGTERM/SIGINT. Idle past its limit it does the
 * same and exits — or, given `BROWSER_WORKER_ENDED_MARKER`, records that it
 * ended and stays quiet (see `parse-worker-env.ts`).
 */
import { writeFile } from 'node:fs/promises';
import { closeSync, openSync, utimesSync } from 'node:fs';
import { parseWorkerEnv } from './parse-worker-env.ts';
import { startBrowserControlWorker } from './browser-control-worker.ts';

const main = async (): Promise<void> => {
  const parsed = parseWorkerEnv(process.env);
  if (!parsed.ok) {
    process.stderr.write(`browser worker refused to start: ${parsed.reason}\n`);
    process.exit(78);
  }
  const { config } = parsed;
  const worker = await startBrowserControlWorker({
    sessionId: config.sessionId,
    controlPublicKey: config.controlPublicKey,
    allowedOrigins: config.allowedOrigins,
    listen: { host: config.host, port: config.port },
    profileRoot: config.profileRoot ?? undefined,
    executablePath: config.executablePath ?? undefined,
    onInstructed: () => {
      if (config.heartbeatFile === null) return;
      try {
        const now = new Date();
        utimesSync(config.heartbeatFile, now, now);
      } catch {
        try {
          closeSync(openSync(config.heartbeatFile, 'a'));
        } catch {
          // A missed heartbeat only makes the session look idle sooner; never fail an instruction over it.
        }
      }
    },
    onExpire: () => {
      if (config.endedMarker === null) return process.exit(0);
      // The browser is closed and the profile gone; stay alive (and silent)
      // so the substrate does not restart this session's browser. The marker
      // names the session, so a late write can never mark a newer one ended.
      void writeFile(config.endedMarker, config.sessionId).then(
        () => setInterval(() => undefined, 1 << 30),
        () => process.exit(0),
      );
    },
  });
  process.stdout.write(`${JSON.stringify({ listening: worker.url })}\n`);

  const stop = (): void => {
    worker.close().then(
      () => process.exit(0),
      () => process.exit(1),
    );
  };
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
  // Last resort: whatever threw, the profile must not outlive the process.
  process.once('uncaughtException', (error) => {
    process.stderr.write(`browser worker crashed: ${error.message}\n`);
    stop();
  });
};

main().catch((error: unknown) => {
  process.stderr.write(`browser worker failed: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
});
