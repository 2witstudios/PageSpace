import { describe, test, vi } from 'vitest';
import { assert } from 'riteway/vitest';
import type { ApiClient } from '@/imago/api/client';

vi.mock('@/imago/retained/lib/upload/orchestrator', () => ({ uploadFileToS3: vi.fn() }));

const { movePages } = await import('./files-browser-actions');

describe('movePages() (IMX-6.9)', () => {
  test('moves pages into a folder through the bulk-move route Move to… uses', async () => {
    const apiFetch = vi.fn(async () => ({}));
    await movePages({ apiFetch } as unknown as ApiClient, ['brief', 'notes'], { driveId: 'd1', parentId: 'archive' });
    assert({
      given: 'two pages dropped onto the Archive folder',
      should: 'POST /api/pages/bulk-move with the ids, the drive and the folder',
      actual: apiFetch.mock.calls,
      expected: [['/api/pages/bulk-move', { method: 'POST', json: { pageIds: ['brief', 'notes'], targetDriveId: 'd1', targetParentId: 'archive' } }]],
    });
  });
});
