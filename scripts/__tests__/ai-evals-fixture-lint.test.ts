import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';
import { bareSuccessFixtures, offEnvelopeGitFixtures, parseSudo } from '../lib/eval-harness/sudo';

const REPO = join(__dirname, '..', '..');
const EVALS = join(REPO, 'apps', 'web', 'ai-evals');

// Directories starting with "_" hold local scratch (calibration candidates), not committed scenarios.
const sudoFiles = (dir: string): string[] =>
  readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return name.startsWith('_') ? [] : sudoFiles(path);
    return name.endsWith('.sudo') ? [path] : [];
  });

describe('bareSuccessFixtures', () => {
  const scenario = (fixtures: string) =>
    parseSudo('x.sudo', `fixtures = """\n${fixtures}\n"""\nuserPrompt = """\nhi\n"""\n- Given a, should b\n`);

  it('flags a fixture whose whole result is {success:true}', () => {
    expect(bareSuccessFixtures(scenario('notify_user {} => {"success":true}\nset_plan {"title":"x"} => { "success": true }'))).toEqual([
      'notify_user {}',
      'set_plan {"title":"x"}',
    ]);
  });

  it('accepts real result shapes and errors', () => {
    expect(
      bareSuccessFixtures(scenario('kill_shell {} => {"success":true,"shellId":"sh_1","killed":true}\nread_page {} => {"success":false,"error":"Page not found"}')),
    ).toEqual([]);
  });
});

describe('offEnvelopeGitFixtures', () => {
  const scenario = (fixtures: string) =>
    parseSudo('x.sudo', `fixtures = """\n${fixtures}\n"""\nuserPrompt = """\nhi\n"""\n- Given a, should b\n`);

  it('flags a successful git_/gh_ fixture that is not the runGitInSandbox envelope', () => {
    expect(
      offEnvelopeGitFixtures(
        scenario('git_commit {} => {"success":true,"sha":"4c5d6e7","output":"done"}\ngh_pr_create {} => {"success":true,"stdout":"https://x/pull/1\\n","exitCode":0}'),
      ),
    ).toEqual(['git_commit {}', 'gh_pr_create {}']);
  });

  it('accepts the envelope, refusals, and tools outside the git/gh family', () => {
    expect(
      offEnvelopeGitFixtures(
        scenario(
          [
            'git_status {} => {"success":true,"stdout":"On branch main\\n","stderr":"","exitCode":0,"truncated":false}',
            'gh_pr_list {} => {"success":false,"error":"GitHub is not connected","reason":"no_connection"}',
            'bash {} => {"success":true,"stdout":"","stderr":"","exitCode":0,"truncated":false,"environment":{"id":"e","label":"l"}}',
          ].join('\n'),
        ),
      ),
    ).toEqual([]);
  });
});

describe('committed .sudo scenarios', () => {
  it('give every fixture the tool\'s real result shape, never a bare {success:true}', () => {
    const offenders = sudoFiles(EVALS).flatMap((file) => {
      const rel = relative(REPO, file);
      return bareSuccessFixtures(parseSudo(rel, readFileSync(file, 'utf8'))).map((f) => `${rel}: ${f}`);
    });
    expect(offenders).toEqual([]);
  });

  it('give every successful git_/gh_ fixture the stdout/stderr/exitCode/truncated envelope those tools return', () => {
    const offenders = sudoFiles(EVALS).flatMap((file) => {
      const rel = relative(REPO, file);
      return offEnvelopeGitFixtures(parseSudo(rel, readFileSync(file, 'utf8'))).map((f) => `${rel}: ${f}`);
    });
    expect(offenders).toEqual([]);
  });
});
