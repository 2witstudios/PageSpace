/**
 * Static invariants of the local-environments migrations (Local Environments
 * epic): `substrate` on `drive_envs`, its CHECKs and the composite-FK
 * target, and the `drive_env_local` sibling.
 *
 * TWO generated files, deliberately. Postgres requires the UNIQUE that a
 * composite FK references to exist BEFORE the FK, and drizzle-kit emits
 * `ADD CONSTRAINT … FOREIGN KEY` ahead of `ADD CONSTRAINT … UNIQUE` when both
 * land in one diff — a single generated file failed to apply against a real
 * Postgres ("no unique constraint matching given keys"). So 0281 carries the
 * column, the unique target and the CHECKs, and 0282 carries the sibling table
 * and its composite FK. Both are drizzle-kit output (generated with the sibling
 * temporarily hidden from the aggregator, then restored), never hand-edited,
 * and `db:migrate` applies them in order in one invocation.
 *
 * Pins the SQL so CI catches a regenerated migration losing the default (which
 * is what lets the CHECKs ship VALID on a populated table), the cascade, the
 * ordering, or the strictly-ADDITIVE guarantee — without a database. Live
 * behaviour is exercised in `drive-env-local.integration.test.ts`.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync } from 'fs';
import path from 'path';

const MIGRATIONS_DIR = path.resolve(__dirname, '../../drizzle');

function load(idx: number) {
  const prefix = String(idx).padStart(4, '0');
  const file = readdirSync(MIGRATIONS_DIR).find((f) => new RegExp(`^${prefix}_.*\\.sql$`).test(f));
  const sql = file ? readFileSync(path.join(MIGRATIONS_DIR, file), 'utf8') : '';
  /** SQL with line comments stripped, so assertions never match prose. */
  const code = sql.split('\n').filter((line) => !line.trimStart().startsWith('--')).join('\n');
  return { file, code };
}

/** The migration whose SQL matches `needle` — by content, so a renumber cannot silently retarget it. */
function loadContaining(needle: RegExp) {
  for (const file of readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith('.sql')).sort()) {
    const sql = readFileSync(path.join(MIGRATIONS_DIR, file), 'utf8');
    const code = sql.split('\n').filter((line) => !line.trimStart().startsWith('--')).join('\n');
    if (needle.test(code)) return { file, code };
  }
  return { file: undefined, code: '' };
}

const first = load(281);
const second = load(282);
const both = `${first.code}\n${second.code}`;

describe('drizzle/0281 + 0282 local environments (substrate, then drive_env_local)', () => {
  it('should exist in the journal as 281 and 282, in that order', () => {
    expect(first.file, 'no 0281_*.sql — run db:generate').toBeDefined();
    expect(second.file, 'no 0282_*.sql — run db:generate').toBeDefined();
    const journal = JSON.parse(readFileSync(path.join(MIGRATIONS_DIR, 'meta/_journal.json'), 'utf8')) as { entries: Array<{ idx: number; tag: string }> };
    expect(journal.entries.find((e) => e.idx === 281)?.tag).toBe(path.basename(first.file ?? '', '.sql'));
    expect(journal.entries.find((e) => e.idx === 282)?.tag).toBe(path.basename(second.file ?? '', '.sql'));
  });

  describe('0281 — the column, the FK target, the CHECKs', () => {
    it("should add drive_envs.substrate as text NOT NULL DEFAULT 'sprite' — the default is what makes the CHECK valid on a populated table", () => {
      expect(first.code).toMatch(/ALTER TABLE "drive_envs" ADD COLUMN "substrate" text DEFAULT 'sprite' NOT NULL/);
    });

    it('should add UNIQUE (id, substrate) — the composite-FK target — BEFORE any FK references it', () => {
      expect(first.code).toMatch(/ADD CONSTRAINT "drive_envs_id_substrate_unique" UNIQUE\("id","substrate"\)/);
      expect(first.code).not.toMatch(/FOREIGN KEY/);
    });

    it('should add drive_envs_local_no_sprite_check forbidding any Sprite pointer on a local row, and the closed-set check', () => {
      expect(first.code).toContain('ADD CONSTRAINT "drive_envs_local_no_sprite_check" CHECK (');
      const check = first.code.slice(first.code.indexOf('drive_envs_local_no_sprite_check'));
      expect(check).toMatch(/"substrate" = 'sprite'/);
      expect(check).toMatch(/"spriteKey" IS NULL/);
      expect(check).toMatch(/"sandboxId" IS NULL/);
      expect(check).toMatch(/"spriteInstanceId" IS NULL/);
      expect(first.code).toMatch(/ADD CONSTRAINT "drive_envs_substrate_check" CHECK \("drive_envs"\."substrate" IN \('sprite', 'local'\)\)/);
    });

    it('should ship the CHECKs VALID (no NOT VALID staging is needed thanks to the default)', () => {
      expect(both).not.toMatch(/NOT VALID/);
    });
  });

  describe('0282 — the sibling and its composite FK', () => {
    it('should create drive_env_local keyed by envId with a COMPOSITE cascading FK (envId, substrate) → drive_envs (id, substrate)', () => {
      expect(second.code).toContain('CREATE TABLE "drive_env_local"');
      expect(second.code).toMatch(/"envId" text PRIMARY KEY NOT NULL/);
      expect(second.code).toMatch(/FOREIGN KEY \("envId","substrate"\) REFERENCES "public"\."drive_envs"\("id","substrate"\) ON DELETE cascade/);
      expect(both).not.toMatch(/FOREIGN KEY \("envId"\) REFERENCES/);
    });

    it("should pin the sibling's substrate to 'local' (the second half of the FK)", () => {
      expect(second.code).toMatch(/"substrate" text DEFAULT 'local' NOT NULL/);
      expect(second.code).toMatch(/CONSTRAINT "drive_env_local_substrate_check" CHECK \("drive_env_local"\."substrate" = 'local'\)/);
    });

    it('should make enrollmentId unique', () => {
      expect(second.code).toMatch(/UNIQUE\("enrollmentId"\)/);
    });

    it('should carry ownerId NOT NULL with a cascading FK to users and an index on it', () => {
      expect(second.code).toMatch(/"ownerId" text NOT NULL/);
      expect(second.code).toMatch(/FOREIGN KEY \("ownerId"\) REFERENCES "public"\."users"\("id"\) ON DELETE cascade/);
      expect(second.code).toMatch(/CREATE INDEX "drive_env_local_owner_id_idx" ON "drive_env_local" USING btree \("ownerId"\)/);
    });

    it("should default bindPolicy to 'owner' and serverPolicy to a deny-by-default object", () => {
      expect(second.code).toMatch(/"bindPolicy" text DEFAULT 'owner' NOT NULL/);
      expect(second.code).toMatch(/"serverPolicy" jsonb DEFAULT '\{"ops":\[\],"checkpoint":false\}'::jsonb NOT NULL/);
      expect(second.code).toMatch(/CONSTRAINT "drive_env_local_bind_policy_check" CHECK/);
    });
  });

  describe('0283 — the sibling becomes the lifecycle row (identity & enrollment)', () => {
    const third = load(283);

    it('should exist in the journal as 283', () => {
      expect(third.file, 'no 0283_*.sql — run db:generate').toBeDefined();
    });

    it('should relax the key columns to NULL (unset until enrolled) and add the enrolled-has-key CHECK', () => {
      for (const column of ['machinePublicKey', 'machineKeyFingerprint', 'serverKeyId']) {
        expect(third.code).toMatch(new RegExp(`ALTER TABLE "drive_env_local" ALTER COLUMN "${column}" DROP NOT NULL`));
      }
      expect(third.code).toContain('ADD CONSTRAINT "drive_env_local_enrolled_has_key_check" CHECK (');
    });

    it('should add the code-hash and challenge columns, all nullable, and never a plaintext code column', () => {
      for (const column of ['enrollmentCodeHash', 'enrollmentCodeExpiresAt', 'enrollmentCodeUsedAt', 'challengeNonce', 'challengeExpiresAt', 'challengeUsedAt']) {
        expect(third.code).toMatch(new RegExp(`ADD COLUMN "${column}" (text|timestamp);`));
      }
      expect(third.code).not.toMatch(/"enrollmentCode" /);
    });

    it('should be additive too: no DROP of a table, column or constraint, no data rewrite', () => {
      expect(third.code).not.toMatch(/DROP (TABLE|COLUMN|CONSTRAINT|INDEX)/i);
      expect(third.code).not.toMatch(/^\s*(UPDATE|DELETE FROM|INSERT INTO)\b/m);
    });
  });

  describe('0285 — the challenge records when it was ISSUED (Codex C15)', () => {
    const fourth = load(285);

    it('should exist in the journal as 0285', () => {
      expect(fourth.file, 'no 0285_*.sql — run db:generate').toBeDefined();
    });

    it('should add exactly one nullable timestamp, challengeIssuedAt, and nothing else', () => {
      expect(fourth.code.trim()).toBe('ALTER TABLE "drive_env_local" ADD COLUMN "challengeIssuedAt" timestamp;');
    });
  });

  it('should be strictly ADDITIVE across both: no DROP of any kind, no touch of agent_workspaces or its env_no_sprite check', () => {
    expect(both).not.toMatch(/DROP (TABLE|COLUMN|CONSTRAINT|INDEX)/i);
    expect(both).not.toMatch(/agent_workspaces/);
    expect(both).not.toContain('agent_workspaces_env_no_sprite_check');
  });

  it('should not backfill or rewrite existing rows (the default covers them)', () => {
    // Statement-level only: `ON DELETE cascade` / `ON UPDATE no action` in the FK are clauses, not writes.
    expect(both).not.toMatch(/^\s*UPDATE\s+"/m);
    expect(both).not.toMatch(/^\s*DELETE\s+FROM\b/m);
    expect(both).not.toMatch(/^\s*INSERT\s+INTO\b/m);
  });

  /**
   * The GA schema delta, as ONE migration. Waves 1-3 were authored as five
   * separate migrations; when master landed its own `0291` the whole chain was
   * re-derived with `db:generate` onto master's, which collapses them into a
   * single file. So this block no longer asserts "one migration, one change" —
   * it asserts that the migration carrying the `bindPolicy` narrowing carries
   * the WHOLE delta and nothing beyond it, which is the property that actually
   * matters and is strictly more than the old block checked.
   *
   * It finds the file by CONTENT, not by number, so the next collision with
   * master renumbers it without touching this test.
   */
  describe('the GA local-environments migration ([D-6] plus waves 2-3)', () => {
    const ga = loadContaining(/ALTER TABLE "drive_env_local" ADD CONSTRAINT "drive_env_local_bind_policy_check"/);

    it('should exist — run db:generate if it does not', () => {
      expect(ga.file, 'no migration carries the bindPolicy CHECK — run db:generate').toBeDefined();
    });

    it('should DROP the old bindPolicy CHECK and ADD one that admits only owner', () => {
      expect(ga.code).toMatch(/ALTER TABLE "drive_env_local" DROP CONSTRAINT "drive_env_local_bind_policy_check";/);
      expect(ga.code).toMatch(/ADD CONSTRAINT "drive_env_local_bind_policy_check" CHECK \("drive_env_local"\."bindPolicy" IN \('owner'\)\)/);
      expect(ga.code).not.toMatch(/'admins'|'members'/);
    });

    it('should add the two tables the audit and the approval mirror need', () => {
      expect(ga.code).toMatch(/CREATE TABLE "drive_env_grant_audit"/);
      expect(ga.code).toMatch(/CREATE TABLE "drive_env_approvals"/);
    });

    it('should add exactly the four columns waves 3 and B (and the owed-Stop marker) need on drive_env_local, and no others', () => {
      const added = [...ga.code.matchAll(/ALTER TABLE "drive_env_local" ADD COLUMN "([^"]+)"/g)].map((m) => m[1]).sort();
      expect(added).toEqual(['daemonEpoch', 'ownerCredentials', 'pauseOwedAt', 'pausedAt']);
      expect(ga.code).not.toMatch(/ALTER TABLE "drive_env_local" DROP COLUMN/);
      expect(ga.code).not.toMatch(/ALTER TABLE "drive_env_local" ALTER COLUMN/);
    });
  });
});

describe('drizzle/0405 local_env_access_levels (LEN-7, LEN-8, LEN-13)', () => {
  const levels = loadContaining(/ADD CONSTRAINT "drive_env_local_access_level_check"/);

  it('should exist and be exactly one migration — run db:generate if it does not', () => {
    const files = readdirSync(MIGRATIONS_DIR).filter((file) => file.endsWith('.sql'));
    expect(files.filter((file) => file.startsWith('0405_'))).toEqual(['0405_local_env_access_levels.sql']);
    expect(levels.file).toBe('0405_local_env_access_levels.sql');
  });

  it('should add exactly the three columns the levels and the exceptions need on drive_env_local, and no others', () => {
    const added = [...levels.code.matchAll(/ALTER TABLE "drive_env_local" ADD COLUMN "([^"]+)"/g)].map((m) => m[1]).sort();
    expect(added).toEqual(['accessLevel', 'agentExceptions', 'effectiveAccessLevel']);
    expect(levels.code).not.toMatch(/ALTER TABLE "drive_env_local" DROP COLUMN/);
  });

  it('should leave the level columns NULLable with NO default — NULL is reserved for a computer paired before levels existed', () => {
    expect(levels.code).toMatch(/ADD COLUMN "accessLevel" text;/);
    expect(levels.code).toMatch(/ADD COLUMN "effectiveAccessLevel" text;/);
    expect(levels.code).not.toMatch(/"accessLevel" text NOT NULL/);
    expect(levels.code).not.toMatch(/"accessLevel"[^;]*DEFAULT/);
  });

  it('should default per-agent exceptions to an empty array, NOT NULL — no agent is restricted until the owner says so', () => {
    expect(levels.code).toMatch(/ADD COLUMN "agentExceptions" jsonb DEFAULT '\[\]'::jsonb NOT NULL;/);
  });

  it('should CHECK each level column against the closed set, with the NULL arm for a pre-level computer', () => {
    expect(levels.code).toMatch(/CHECK \("drive_env_local"\."accessLevel" IS NULL OR "drive_env_local"\."accessLevel" IN \('files_only', 'ask_me', 'full_access'\)\)/);
    expect(levels.code).toMatch(/CHECK \("drive_env_local"\."effectiveAccessLevel" IS NULL OR "drive_env_local"\."effectiveAccessLevel" IN \('files_only', 'ask_me', 'full_access'\)\)/);
    expect(levels.code).toContain(`jsonb_typeof("drive_env_local"."agentExceptions") = 'array'`);
  });

  it('should widen the approval-mirror scope CHECK to admit the chat scope (LEN-3) and nothing else', () => {
    expect(levels.code).toMatch(/ALTER TABLE "drive_env_approvals" DROP CONSTRAINT "drive_env_approvals_scope_check";/);
    expect(levels.code).toMatch(/CHECK \("drive_env_approvals"\."scope" IN \('chat', 'session', '30d', 'until_revoked'\)\)/);
  });

  it('should write NO data migration — existing rows keep their stored values (LEN-7, LEN-12): no UPDATE, no backfill', () => {
    expect(levels.code).not.toMatch(/\bUPDATE\b/i);
    expect(levels.code).not.toMatch(/\bINSERT\b/i);
    expect(levels.code).not.toMatch(/visibleToGlobalAssistant/);
    expect(levels.code).not.toMatch(/ownerCredentials/);
  });
});
