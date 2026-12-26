/** When an upgrade moves chats by itself: only from the release that no longer has them, and never in production. */
import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { CHAT_MOVE_GATE, MOVE_CHATS_ENV, MOVED_BY_HAND_ENV } from '../../packages/db/src/chat-move-gate';

const root = resolve(__dirname, '../..');
const read = (path: string) => readFileSync(resolve(root, path), 'utf8');

describe('the move of chats during an upgrade', () => {
  it('should be on: this release cannot open a chat without a page', () => {
    expect(CHAT_MOVE_GATE.onUpgrade).toBe(true);
  });

  it('should run before the migration that refuses such chats, and that is on', () => {
    expect(CHAT_MOVE_GATE.onUpgrade).toBe(true);
    expect(read('packages/db/drizzle/meta/_journal.json')).toContain(`"${CHAT_MOVE_GATE.before}"`);
    expect(read(`packages/db/drizzle/${CHAT_MOVE_GATE.before}.sql`)).toContain(`CHECK ("conversations"."type" <> 'global')`);
  });

  it('should be asked for by the Compose files only, so that a deploy to production never starts it', () => {
    const files = readdirSync(resolve(root, '.github/workflows')).map((file) => `.github/workflows/${file}`);
    for (const file of [...files, 'apps/web/Dockerfile.migrate', 'package.json', 'packages/db/package.json']) expect(read(file), file).not.toContain(MOVE_CHATS_ENV);
    for (const file of ['docker-compose.yml', 'infrastructure/docker-compose.tenant.yml']) expect(read(file)).toContain(`${MOVE_CHATS_ENV}=1 bun run db:migrate &&`);
  });

  it('should be known to a deploy, for staging and production, as moved by a person, and to nothing an install runs', () => {
    expect(read('.github/workflows/docker-images.yml').match(new RegExp(`--env "BILLING_CUTOVER_OFFLINE=[^"]*" --env ${MOVED_BY_HAND_ENV}=true`, 'g'))).toHaveLength(2);
    for (const file of ['docker-compose.yml', 'infrastructure/docker-compose.tenant.yml', 'infrastructure/scripts/tenant-stack.sh', 'apps/control-plane/src/services/tenant-lifecycle.ts', 'apps/web/Dockerfile.migrate']) {
      expect(read(file), file).not.toContain(MOVED_BY_HAND_ENV);
    }
  });
});
