import { test, expect } from '../fixtures/auth.fixture';

test.describe('File uploads', () => {
  // ── Auth guards ──────────────────────────────────────────────────────────────

  test('GET /api/files/:id/view returns 401 for unauthenticated request', async ({ browser, baseURL }) => {
    // Signed out for certain: a new context takes the project's storageState unless told otherwise.
    const ctx = await browser.newContext({ baseURL, storageState: { cookies: [], origins: [] } });
    const response = await ctx.request.get('/api/files/some-file-id/view', {
      maxRedirects: 0,
    });
    expect(response.status()).toBe(401);
    await ctx.close();
  });

  test('GET /api/files/:id/view returns 404 for unknown id', async ({ page }) => {
    // Authenticated session (from storageState) but nonexistent ID
    const response = await page.request.get('/api/files/nonexistent-id-000000000000/view', {
      maxRedirects: 0,
    });
    // 404 (not found in pages or files table)
    expect(response.status()).toBe(404);
  });

  // ── Upload validation (presign contract) ─────────────────────────────────────

  test('POST /api/upload/presign returns 400 when required fields are missing', async ({ page, driveId }) => {
    const csrf = await page.request.get('/api/auth/csrf');
    const { csrfToken } = (await csrf.json()) as { csrfToken: string };

    const response = await page.request.post('/api/upload/presign', {
      headers: { 'X-CSRF-Token': csrfToken },
      data: { driveId }, // missing contentHash / filename / mimeType / fileSize
    });
    expect(response.status()).toBe(400);
    const body = (await response.json()) as { error?: string };
    expect(body.error).toMatch(/missing required fields/i);
  });

  test('POST /api/upload/presign returns 400 for an invalid content hash', async ({ page, driveId }) => {
    const csrf = await page.request.get('/api/auth/csrf');
    const { csrfToken } = (await csrf.json()) as { csrfToken: string };

    const response = await page.request.post('/api/upload/presign', {
      headers: { 'X-CSRF-Token': csrfToken },
      data: {
        contentHash: 'not-a-valid-sha256-hash',
        driveId,
        filename: 'test.pdf',
        mimeType: 'application/pdf',
        fileSize: 1024,
      },
    });
    expect(response.status()).toBe(400);
  });
});
