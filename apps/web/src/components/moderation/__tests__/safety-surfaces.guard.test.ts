/**
 * Guideline 1.2 needs report and block where users meet each other. The pages
 * are too heavy to render here, so this pins the wiring; the behaviour lives in
 * UserSafetyMenu / BlockedUsersList and their own tests.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const SRC = join(__dirname, '../../..');
const read = (path: string) => readFileSync(join(SRC, path), 'utf8');

describe('report and block surfaces', () => {
  it('given a direct message conversation, should offer report and block for the other person in its header', () => {
    const page = read('app/(classic)/dashboard/dms/[conversationId]/page.tsx');
    expect(page).toMatch(/<UserSafetyMenu[\s\S]*?userId=\{otherUser\.id\}[\s\S]*?conversationId=\{/);
  });

  it('given the connections page, should offer block for a connection and list blocked users to unblock', () => {
    const page = read('app/(classic)/dashboard/connections/page.tsx');
    expect(page).toMatch(/\/api\/users\/\$\{[^}]+\}\/block/);
    expect(page).toMatch(/<BlockedUsersList\s*\/>/);
  });

  it("given an Imago direct message, should offer report and block for the other person in the shell's conversation head", () => {
    const head = read('imago/ui/messages/dm-head/conversation-head.tsx');
    expect(head).toMatch(/<UserSafetyMenu[\s\S]*?userId=\{thread\.otherUserId\}[\s\S]*?conversationId=\{/);
    expect(read('imago/ui/frame/shell/shell.tsx')).toMatch(/<ConversationHead\s+conversationId=\{/);
  });

  it("given Imago's connections page, should offer block for a connection and list blocked users to unblock", () => {
    expect(read('app/(imago)/imago/(shell)/account/connections/page.tsx')).toContain("'@/imago/retained/app/dashboard/connections/page'");
    const page = read('imago/retained/app/dashboard/connections/page.tsx');
    expect(page).toMatch(/post\(`\/api\/users\/\$\{[^}]+\}\/block/);
    expect(page).toMatch(/del\(`\/api\/users\/\$\{[^}]+\}\/block/);
    expect(page).toMatch(/blockedConnections\.map\([\s\S]*?handleUnblockUser\(/);
  });
});
