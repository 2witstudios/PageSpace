import { beforeEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import request from 'supertest';

const { addJob, findMultipartUpload } = vi.hoisted(() => ({ addJob: vi.fn(), findMultipartUpload: vi.fn() }));
vi.mock('../../server', () => ({ queueManager: { addJob } }));
vi.mock('@pagespace/lib/services/multipart-uploads', () => ({ findMultipartUpload }));
vi.mock('@pagespace/lib/logging/logger-config', () => ({ loggers: { processor: { error: vi.fn() } } }));

import { uploadsRouter } from '../uploads';

const bound = { userId: 'u1', resourceBinding: { type: 'user', id: 'u1' } };
const post = (auth: unknown) => {
  const app = express();
  app.use((req, _res, next) => { req.auth = auth as typeof req.auth; next(); });
  app.use('/api/uploads', uploadsRouter);
  return request(app).post('/api/uploads/up1/verify');
};

beforeEach(() => {
  vi.resetAllMocks();
  findMultipartUpload.mockResolvedValue({ status: 'verifying' });
});

describe('POST /api/uploads/:uploadId/verify', () => {
  it('queues the check once, of the uploader\'s own upload', async () => {
    expect((await post(bound)).status).toBe(202);
    expect(findMultipartUpload).toHaveBeenCalledWith('up1', 'u1');
    expect(addJob).toHaveBeenCalledWith('verify-large-upload', { uploadId: 'up1' }, { singletonKey: 'up1' });
  });

  it.each([
    [401, undefined],
    [403, { userId: 'u1' }],
    [403, { userId: 'u1', resourceBinding: { type: 'user', id: 'u2' } }],
    [403, { userId: 'u1', resourceBinding: { type: 'page', id: 'u1' } }],
  ])('answers %i to %j', async (status, auth) => {
    expect((await post(auth)).status).toBe(status);
    expect(addJob).not.toHaveBeenCalled();
  });

  it('refuses an upload that is not the caller\'s, or not waiting for a check', async () => {
    findMultipartUpload.mockResolvedValueOnce(null);
    expect((await post(bound)).status).toBe(404);
    findMultipartUpload.mockResolvedValueOnce({ status: 'uploading' });
    expect((await post(bound)).status).toBe(409);
    expect(addJob).not.toHaveBeenCalled();
  });

  it('is content when the check is already queued, and says so when it could not be', async () => {
    addJob.mockRejectedValueOnce(new Error('Job duplicate or rejected by queue'));
    expect((await post(bound)).status).toBe(202);
    addJob.mockRejectedValueOnce(new Error('database is down'));
    expect((await post(bound)).status).toBe(500);
  });
});
