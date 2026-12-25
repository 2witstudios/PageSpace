import { describe, it, expect } from 'vitest';
import { execFileSync } from 'child_process';
import { readFileSync, accessSync, constants, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join, resolve } from 'path';

const SCRIPT = resolve(__dirname, '../scripts/tenant-stack.sh');

function runScript(args: string): { code: number; stdout: string; stderr: string } {
  try {
    const stdout = execFileSync('bash', [SCRIPT, ...args.split(' ').filter(Boolean)], {
      encoding: 'utf-8',
      timeout: 5_000,
      env: { ...process.env, DRY_RUN: '1' },
    });
    return { code: 0, stdout, stderr: '' };
  } catch (err: unknown) {
    const e = err as { status: number; stdout: string; stderr: string };
    return { code: e.status, stdout: e.stdout ?? '', stderr: e.stderr ?? '' };
  }
}

describe('tenant-stack.sh', () => {
  describe('file properties', () => {
    it('given the script, should exist', () => {
      expect(() => accessSync(SCRIPT)).not.toThrow();
    });

    it('given the script, should be executable', () => {
      expect(() => accessSync(SCRIPT, constants.X_OK)).not.toThrow();
    });
  });

  describe('command parsing', () => {
    it('given no arguments, should exit with code 1', () => {
      const { code } = runScript('');
      expect(code).toBe(1);
    });

    it('given an unknown command, should exit with code 1', () => {
      const { code } = runScript('frobnicate test-tenant');
      expect(code).toBe(1);
    });

    it('given a command but no slug, should exit with code 1', () => {
      const { code } = runScript('up');
      expect(code).toBe(1);
    });
  });

  describe('slug validation', () => {
    it('given a slug with special characters, should exit with code 1', () => {
      const { code } = runScript('up bad!slug');
      expect(code).toBe(1);
    });

    it('given a slug with uppercase, should exit with code 1', () => {
      const { code } = runScript('up BadSlug');
      expect(code).toBe(1);
    });
  });

  describe('upgrade', () => {
    const MIGRATE = 'run --rm --no-deps -T migrate';
    const ASK = `run --rm --no-deps -T migrate sh -c [ ! -f scripts/chats-to-move.ts ] || exec bun scripts/chats-to-move.ts`;
    const READY = [
      'pull',
      'up -d --no-recreate --wait postgres postgres-admin',
      expect.stringContaining('exec -T postgres sh -c'),
      ASK,
    ];
    const RECREATE = ['processor', 'web', 'realtime', 'cron'].map((s) => `up -d --no-deps ${s}`);
    const STOPPED_ON_0411 = 'agent_workspaces drive backfill (0411): 1 agent_workspaces row(s) have no drive';

    /**
     * Runs `upgrade` against a stand-in docker that logs each compose action. `stub` is the shell it
     * runs after logging; $action is the action and $runs how many times it has been asked for.
     */
    function upgrade(stub: string): { code: number; actions: string[]; stderr: string } {
      const dir = mkdtempSync(join(tmpdir(), 'tenant-stack-'));
      const log = join(dir, 'log');
      try {
        writeFileSync(log, '');
        writeFileSync(
          join(dir, 'docker'),
          `#!/usr/bin/env bash
action="$*"
action="\${action#* --env-file /x/.env }"
printf '%s\\n' "$IMAGE_TAG|$action" >> '${log}'
runs="$(grep -cxF -- "$IMAGE_TAG|$action" '${log}')"
${stub}
[[ "$action" == 'exec -T postgres'* ]] && echo f
exit 0
`,
          { mode: 0o755 },
        );
        let code = 0;
        let stderr = '';
        try {
          execFileSync('bash', [SCRIPT, 'upgrade', 'acme', '--env-file', '/x/.env', '--image-tag', 'v2'], {
            encoding: 'utf-8',
            stdio: 'pipe',
            timeout: 8_000,
            env: { ...process.env, DRY_RUN: '', PATH: `${dir}:${process.env.PATH}` },
          });
        } catch (err: unknown) {
          const e = err as { status: number; stderr: string };
          code = e.status;
          stderr = e.stderr;
        }
        const lines = readFileSync(log, 'utf-8').split('\n').filter(Boolean);
        expect(lines.every((l) => l.startsWith('v2|'))).toBe(true);
        return { code, stderr, actions: lines.map((l) => l.slice('v2|'.length)) };
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }

    it('given an upgrade, should migrate after pulling and before recreating any service', () => {
      const { code, actions } = upgrade('');
      expect(code).toBe(0);
      expect(actions).toEqual([...READY, MIGRATE, ...RECREATE]);
    });

    it('given a failed migration, should exit 1 without recreating any service', () => {
      const { code, actions, stderr } = upgrade(`[[ "$action" == '${MIGRATE}' ]] && exit 3`);
      expect(code).toBe(1);
      expect(actions).toEqual([...READY, MIGRATE]);
      expect(stderr).toContain('No service was recreated');
    });

    it('given a tenant migration 0411 stops on, should create the Home drives, migrate again and finish', () => {
      const { code, actions } = upgrade(
        `[[ "$action" == '${MIGRATE}' && $runs == 1 ]] && { echo '${STOPPED_ON_0411}'; exit 1; }`,
      );
      expect(code).toBe(0);
      expect(actions).toEqual([
        ...READY, MIGRATE, expect.stringContaining('exec bun scripts/backfill-imago-agents.ts'), MIGRATE, ...RECREATE,
      ]);
      expect(actions[5]).toContain('[ -n "$ENCRYPTION_KEY" ] ||');
    });

    it('given the Home drive backfill fails, should exit 1 without migrating again', () => {
      const { code, actions } = upgrade(
        `[[ "$action" == '${MIGRATE}' ]] && { echo '${STOPPED_ON_0411}'; exit 1; }; [[ "$action" == *backfill* ]] && exit 1`,
      );
      expect(code).toBe(1);
      expect(actions).toHaveLength(6);
    });

    it('given 0411 still stops after the backfill, should exit 1 instead of looping', () => {
      const { code, actions } = upgrade(`[[ "$action" == '${MIGRATE}' ]] && { echo '${STOPPED_ON_0411}'; exit 1; }`);
      expect(code).toBe(1);
      expect(actions).toHaveLength(7);
    });

    describe('given a release that moves chats', () => {
      const YES = `[[ "$action" == *chats-to-move.ts* ]] && { echo CHATS_TO_MOVE=yes; exit 0; }`;
      const STOP = 'stop cron web realtime processor';

      it('should stop the app before migrating, and start the new one after', () => {
        expect(upgrade(YES)).toMatchObject({ code: 0, actions: [...READY, STOP, MIGRATE, ...RECREATE] });
      });

      it('and a move that fails, should say that the app is stopped and both ways on', () => {
        const { code, actions, stderr } = upgrade(`${YES}; [[ "$action" == '${MIGRATE}' ]] && exit 1`);
        expect({ code, actions }).toEqual({ code: 1, actions: [...READY, STOP, MIGRATE] });
        expect(stderr).toContain('its app is STOPPED');
        expect(stderr).toContain('run the same command again');
        expect(stderr).toContain('--env-file /x/.env ps -aq cron web realtime processor)');
        expect(stderr).not.toContain('what was running still is');
      });

      it('and an answer that cannot be had, should change nothing', () => {
        const { code, actions, stderr } = upgrade(`[[ "$action" == *chats-to-move.ts* ]] && exit 1`);
        expect({ code, actions }).toEqual({ code: 1, actions: READY });
        expect(stderr).toContain('what was running still is');
      });
    });

    it('given migration 0256 is still pending, should exit 1 before migrating', () => {
      const { code, actions, stderr } = upgrade(`[[ "$action" == 'exec -T postgres'* ]] && { echo t; exit 0; }`);
      expect(code).toBe(1);
      expect(actions).toEqual(READY.slice(0, -1));
      expect(stderr).toContain('0256 is pending');
    });

    it('given another failure that prints the SQL of 0411, should not run the backfill', () => {
      const { code, actions } = upgrade(
        `[[ "$action" == '${MIGRATE}' ]] && { echo 'agent_workspaces drive backfill (0411): % agent_workspaces row(s)'; exit 1; }`,
      );
      expect(code).toBe(1);
      expect(actions).toEqual([...READY, MIGRATE]);
    });

    it('given the 0411 migration, should look for text the migration really raises, in both upgrade paths', () => {
      const root = resolve(__dirname, '../..');
      const read = (file: string) => readFileSync(join(root, file), 'utf-8');
      expect(read('packages/db/drizzle/0411_agent_workspaces_drive_backfill.sql')).toContain(
        "RAISE EXCEPTION 'agent_workspaces drive backfill (0411): % agent_workspaces row",
      );
      expect(read('infrastructure/scripts/tenant-stack.sh')).toContain(
        'agent_workspaces drive backfill \\(0411\\): [0-9]+ agent_workspaces row',
      );
      expect(read('apps/control-plane/src/services/tenant-lifecycle.ts')).toContain(
        'agent_workspaces drive backfill \\(0411\\): \\d+ agent_workspaces row',
      );
    });
  });

  describe('script content', () => {
    const content = readFileSync(SCRIPT, 'utf-8');

    it('given the script, should reference docker compose with project name prefix ps-', () => {
      expect(content).toContain('docker compose -p');
      expect(content).toMatch(/ps-/);
    });

    it('given the script, should reference docker-compose.tenant.yml', () => {
      expect(content).toContain('docker-compose.tenant.yml');
    });

    it('given the script, should use --env-file flag', () => {
      expect(content).toContain('--env-file');
    });
  });
});
