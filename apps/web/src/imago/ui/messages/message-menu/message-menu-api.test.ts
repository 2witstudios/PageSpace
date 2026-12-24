import { describe, expect, it, vi } from 'vitest';
import type { ApiClient } from '@/imago/api/client';
import { markChannelRead, markDmRead } from './message-menu-api';

const clientOf = () => ({ apiFetch: vi.fn(async () => ({})) }) as unknown as ApiClient & { apiFetch: ReturnType<typeof vi.fn> };

describe('message menu writes (IMX-6.4)', () => {
  it('marks a channel read by moving its read watermark', async () => {
    const client = clientOf();
    await markChannelRead(client, 'ops/1');
    expect(client.apiFetch).toHaveBeenCalledWith('/api/channels/ops%2F1/read', { method: 'POST', json: {} });
  });

  it('marks a DM read with a PATCH on the conversation', async () => {
    const client = clientOf();
    await markDmRead(client, 'c 1');
    expect(client.apiFetch).toHaveBeenCalledWith('/api/messages/c%201', { method: 'PATCH', json: {} });
  });
});
