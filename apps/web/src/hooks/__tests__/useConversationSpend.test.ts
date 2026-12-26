// @vitest-environment jsdom
import '@/test/imago-setup';
import { describe, it, expect } from 'vitest';

import { conversationSpendKey } from '@/hooks/useConversationSpend';
import { driveWalletKey } from '@/hooks/useDriveWallet';

describe('the spend source request keys', () => {
  it('SPEND-3 (partial) a conversation is read by its id alone; the server resolves its drive', () => {
    expect(conversationSpendKey('c 1')).toBe('/api/wallets/conversations/c%201');
  });

  it('UI-9 (partial) no conversation, or no drive, means no request', () => {
    expect(conversationSpendKey(null)).toBeNull();
    expect(driveWalletKey(null)).toBeNull();
    expect(driveWalletKey('d1')).toBe('/api/drives/d1/wallet');
  });
});
