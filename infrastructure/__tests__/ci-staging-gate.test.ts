/**
 * docker-images.yml staging tier gate + ci.yml destructive-migration baseline.
 *
 * Pins the properties a careless edit would break:
 *  - deploy-staging and smoke-test run ONLY when vars.STAGING_ENABLED is 'true' (the
 *    staging Fly app / DB / fly-staging environment must exist first);
 *  - prod (deploy-fly) still depends on smoke-test, yet is not skipped when smoke-test is
 *    skipped by the disabled gate — and with staging enabled it requires a smoke-test
 *    success (fail closed);
 *  - the migration gate never diffs against HEAD~1 (which checks only the final commit
 *    of a manual deploy) and resolves its baseline through the tested script.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { resolve } from 'path';
import { parse } from 'yaml';

interface Job {
  needs?: string | string[];
  if?: string;
  permissions?: Record<string, string>;
  steps?: { name?: string; run?: string; env?: Record<string, string> }[];
}

const load = (file: string) =>
  (parse(readFileSync(resolve(__dirname, '../../.github/workflows', file), 'utf-8')) as { jobs: Record<string, Job> }).jobs;

const deployJobs = load('docker-images.yml');
const ciJobs = load('ci.yml');
const compact = (s: string | undefined) => (s ?? '').replace(/\s+/g, ' ').trim();

describe('docker-images.yml staging gate', () => {
  it('given deploy-staging and smoke-test, should both be gated on STAGING_ENABLED', () => {
    expect({
      deployStaging: compact(deployJobs['deploy-staging'].if).includes("vars.STAGING_ENABLED == 'true'"),
      smokeTest: compact(deployJobs['smoke-test'].if).includes("vars.STAGING_ENABLED == 'true'"),
    }).toEqual({ deployStaging: true, smokeTest: true });
  });

  it('given deploy-fly, should still need smoke-test and spell out the skip-vs-success rule', () => {
    const job = deployJobs['deploy-fly'];
    const condition = compact(job.if);

    expect({
      needsSmokeTest: ([] as string[]).concat(job.needs ?? []).includes('smoke-test'),
      notCancelled: condition.startsWith('!cancelled()'),
      requiresBuild: condition.includes("needs.build-and-push.result == 'success'"),
      requiresCi: condition.includes("needs.ci.result == 'success'"),
      smokeSuccess: condition.includes("needs.smoke-test.result == 'success'"),
      skipOnlyWhenDisabled: condition.includes("(vars.STAGING_ENABLED != 'true' && needs.smoke-test.result == 'skipped')"),
      masterOnly: condition.includes("github.ref == 'refs/heads/master'"),
      notBuildOnly: condition.includes('inputs.build_only != true'),
    }).toEqual({
      needsSmokeTest: true,
      notCancelled: true,
      requiresBuild: true,
      requiresCi: true,
      smokeSuccess: true,
      skipOnlyWhenDisabled: true,
      masterOnly: true,
      notBuildOnly: true,
    });
  });
});

describe('ci.yml destructive-migration baseline', () => {
  const job = ciJobs['migration-safety'];
  const step = job.steps?.find((s) => s.name === 'Check for unacknowledged destructive migrations');

  it('given the gate step, should resolve its baseline via the script and never fall back to HEAD~1', () => {
    expect({
      usesResolver: (step?.run ?? '').includes('scripts/deploy/resolve-migration-baseline.sh "$EVENT_BASE_SHA"'),
      headTilde: /HEAD~/.test(step?.run ?? ''),
      eventShaViaEnv: step?.env?.EVENT_BASE_SHA,
      actionsRead: job.permissions?.actions,
    }).toEqual({
      usesResolver: true,
      headTilde: false,
      eventShaViaEnv: '${{ github.event.pull_request.base.sha || github.event.before }}',
      actionsRead: 'read',
    });
  });
});
