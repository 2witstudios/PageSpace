import { beforeEach, describe, expect, it, vi } from 'vitest';

const limit = vi.fn();
vi.mock('@pagespace/db/db', () => ({ db: { select: () => ({ from: () => ({ where: () => ({ limit }) }) }) } }));
const canUserAccessFile = vi.fn();
vi.mock('@pagespace/lib/permissions/file-access', () => ({ canUserAccessFile: (...a: unknown[]) => canUserAccessFile(...a) }));

import { credentialActor } from '@pagespace/lib/permissions/access-actor';
import { canAttachStoredFiles } from '../stored-file-access';

const actor = credentialActor('user-1', null);
const FILE_A = { id: 'file-a', driveId: 'drive-1' };
const FILE_B = { id: 'file-b', driveId: null };

describe('canAttachStoredFiles', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    limit.mockResolvedValue([FILE_A, FILE_B]);
    canUserAccessFile.mockResolvedValue(true);
  });

  it('allows files the sender can open, naming one twice included', async () => {
    expect(await canAttachStoredFiles(actor, ['file-a', 'file-b', 'file-a'])).toBe(true);
    expect(canUserAccessFile).toHaveBeenCalledWith(actor, 'file-a', 'drive-1');
    expect(canUserAccessFile).toHaveBeenCalledWith(actor, 'file-b', null);
  });

  it('refuses the lot when one of them is not theirs to open', async () => {
    canUserAccessFile.mockImplementation(async (_actor, id) => id === 'file-a');
    expect(await canAttachStoredFiles(actor, ['file-a', 'file-b'])).toBe(false);
  });

  it('refuses a file that does not exist', async () => {
    limit.mockResolvedValue([FILE_A]);
    expect(await canAttachStoredFiles(actor, ['file-a', 'file-b'])).toBe(false);
  });

  it('asks nothing for a message without files', async () => {
    expect(await canAttachStoredFiles(actor, [])).toBe(true);
    expect(limit).not.toHaveBeenCalled();
  });
});
