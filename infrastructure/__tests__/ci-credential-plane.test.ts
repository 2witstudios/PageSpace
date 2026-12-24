/**
 * docker-images.yml credential plane steps (agent accounts slice 1, deploy).
 * Pins the properties a careless edit would break: both steps stay behind the
 * CREDENTIAL_PLANE_ENABLED gate, the one-shot gets the OWNER URL under its own
 * name and runs inside the plane's app, its machine is cleaned up there, and the
 * plane rolls out before web (web calls the plane's routes).
 */
import { describe, it, expect } from 'vitest';
import { spawnSync } from 'child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join, resolve } from 'path';
import { parse } from 'yaml';

const WORKFLOW_PATH = resolve(__dirname, '../../.github/workflows/docker-images.yml');

interface WorkflowStep {
  name?: string;
  if?: string;
  run?: string;
  env?: Record<string, string>;
}

interface WorkflowFile {
  jobs: Record<string, { steps?: WorkflowStep[] }>;
}

const steps = (parse(readFileSync(WORKFLOW_PATH, 'utf-8')) as WorkflowFile).jobs['deploy-fly'].steps ?? [];
const indexOf = (name: string) => steps.findIndex((step) => step.name === name);
const migrate = steps[indexOf('Run credential plane migrations')];
const deploy = steps[indexOf('Deploy credential plane')];

describe('docker-images.yml credential plane steps', () => {
  it('given the deploy-fly job, should define both the migration and the deploy step', () => {
    expect({ migrate: migrate !== undefined, deploy: deploy !== undefined }).toEqual({ migrate: true, deploy: true });
  });

  it('given both steps, should be gated on CREDENTIAL_PLANE_ENABLED', () => {
    expect([migrate.if, deploy.if]).toEqual([
      "${{ vars.CREDENTIAL_PLANE_ENABLED == 'true' }}",
      "${{ vars.CREDENTIAL_PLANE_ENABLED == 'true' }}",
    ]);
  });

  it('given the migration step, should pass the owner URL under its own name from a GitHub secret, never the runtime name', () => {
    const actual = {
      fromSecret: migrate.env?.PLANE_METADATA_DATABASE_URL_MIGRATE,
      viaEnvFlag: migrate.run?.includes('--env PLANE_METADATA_DATABASE_URL_MIGRATE="$PLANE_METADATA_DATABASE_URL_MIGRATE"'),
      setsRuntimeName: /--env PLANE_METADATA_DATABASE_URL=/.test(migrate.run ?? ''),
    };
    expect(actual).toEqual({ fromSecret: '${{ secrets.PLANE_METADATA_DATABASE_URL_MIGRATE }}', viaEnvFlag: true, setsRuntimeName: false });
  });

  it('given the migration step, should run credential-plane:migrate in the plane app and clean its machine up there', () => {
    const run = migrate.run ?? '';
    const actual = {
      command: run.includes('credential-plane:migrate'),
      app: run.includes('--app pagespace-credential-plane'),
      diagnosticsApp: run.includes('export MIGRATION_APP=pagespace-credential-plane'),
      failsOnBadState: run.includes('failed') && run.includes('destroyed'),
    };
    expect(actual).toEqual({ command: true, app: true, diagnosticsApp: true, failsOnBadState: true });
  });

  it('given every image push is refused, should fail without starting the migration', () => {
    const binDir = mkdtempSync(join(tmpdir(), 'credential-plane-fakebin-'));
    const calls = join(binDir, 'calls.txt');
    const fake = (name: string, body: string) => {
      writeFileSync(join(binDir, name), `#!/bin/sh\n${body}\n`);
      chmodSync(join(binDir, name), 0o755);
    };
    fake('docker', `echo "docker $*" >> "${calls}"\n[ "$1" != push ]`);
    fake('flyctl', `echo "flyctl $*" >> "${calls}"`);
    fake('sleep', 'exit 0');

    try {
      // `bash -e` is how GitHub runs a step that names no shell.
      const result = spawnSync('bash', ['-e', '-c', migrate.run ?? ''], {
        cwd: resolve(__dirname, '../..'),
        env: {
          PATH: `${binDir}:${process.env.PATH}`,
          RUNNER_TEMP: binDir,
          RELEASE_IMAGE_TAG: 'sha-abc1234',
          FLY_API_TOKEN: 'fake-token',
          PLANE_METADATA_DATABASE_URL_MIGRATE: 'postgres://fake',
        },
        encoding: 'utf-8',
      });
      const log = existsSync(calls) ? readFileSync(calls, 'utf-8') : '';

      expect({
        failed: result.status !== 0,
        pushes: log.match(/^docker push/gm)?.length,
        started: log.includes('flyctl machine run'),
      }).toEqual({ failed: true, pushes: 4, started: false });
    } finally {
      rmSync(binDir, { recursive: true, force: true });
    }
  });

  it('given the migration step, should run the pushed image from the registry so flyctl does not upload it again', () => {
    expect(migrate.run).toMatch(/flyctl machine run \S+ \\\n\s+--build-remote-only /);
  });

  it('given the deploy order, should migrate after the main and admin migrations and deploy the plane before web', () => {
    const actual = {
      afterAdminMigrations: indexOf('Run credential plane migrations') > indexOf('Run admin migrations'),
      migrateBeforeDeploy: indexOf('Run credential plane migrations') < indexOf('Deploy credential plane'),
      planeBeforeWeb: indexOf('Deploy credential plane') < indexOf('Deploy web'),
    };
    expect(actual).toEqual({ afterAdminMigrations: true, migrateBeforeDeploy: true, planeBeforeWeb: true });
  });
});
