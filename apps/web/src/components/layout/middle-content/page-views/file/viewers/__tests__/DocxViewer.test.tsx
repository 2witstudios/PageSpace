import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { TreePage } from '@/hooks/usePageTree';
import DocxViewer from '../DocxViewer';

const { push, post, fetchWithAuth, renderAsync, toast } = vi.hoisted(() => ({
  push: vi.fn(),
  post: vi.fn(),
  fetchWithAuth: vi.fn(),
  renderAsync: vi.fn(),
  toast: { success: vi.fn(), error: vi.fn() },
}));
vi.mock('@/imago/retained-adapters/navigation', () => ({
  useRouter: () => ({ push }),
  useParams: () => ({ driveId: 'drive-1' }),
}));
vi.mock('@/lib/auth/auth-fetch', () => ({ fetchWithAuth, post }));
vi.mock('docx-preview', () => ({ renderAsync }));
vi.mock('sonner', () => ({ toast }));

const DOCX = [0x50, 0x4b, 0x03, 0x04];
const DOC = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1];
const page = (mimeType: string) => ({ id: 'file-1', title: 'Report.doc', originalFileName: 'Report.doc', mimeType }) as TreePage;

const show = (bytes: number[], mimeType = 'application/msword') => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(new Uint8Array(bytes))));
  render(<DocxViewer page={page(mimeType)} />);
};

/** Start a conversion the test settles itself, as a request that has its answer when Cancel comes would. */
async function startConversion() {
  let settle!: { resolve: (value: { pageId: string }) => void; reject: (reason: Error) => void };
  post.mockImplementationOnce(() => new Promise((resolve, reject) => { settle = { resolve, reject }; }));
  fireEvent.click(await screen.findByRole('button', { name: 'Convert to Document' }));
  fireEvent.click(screen.getByRole('button', { name: 'Convert' }));
  await screen.findByRole('button', { name: 'Converting...' });
  const signal = (post.mock.lastCall?.[2] as { signal?: AbortSignal } | undefined)?.signal;
  return { settle, signal };
}

describe('DocxViewer', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    fetchWithAuth.mockImplementation(async () => Response.json({ url: 'https://storage.test/file' }));
    renderAsync.mockResolvedValue(undefined);
  });

  it.each(['application/msword', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'])(
    'says an old .doc file (stored as %s) has to be saved as .docx, and offers no conversion',
    async (mimeType) => {
      show(DOC, mimeType);
      expect(await screen.findByText(/save it as \.docx/)).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Convert to Document' })).not.toBeInTheDocument();
      expect(renderAsync).not.toHaveBeenCalled();
    },
  );

  it('does not call a file that is encrypted in storage an old one', async () => {
    show([...Buffer.from('PSE1')]);
    expect(await screen.findByRole('button', { name: 'Convert to Document' })).toBeInTheDocument();
  });

  it('previews and converts a .docx file that is stored with the .doc type', async () => {
    show(DOCX);
    const { settle } = await startConversion();
    expect(renderAsync).toHaveBeenCalled();
    await act(async () => settle.resolve({ pageId: 'new-page' }));
    expect(push).toHaveBeenCalledWith('/dashboard/drive-1/new-page');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it.each([
    ['Cancel', () => fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))],
    ['Escape', () => fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' })],
  ])('stops the conversion and closes on %s, without waiting for the request to end', async (_name, leave) => {
    show(DOCX);
    const { settle, signal } = await startConversion();
    leave();
    expect(signal?.aborted).toBe(true);
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());

    await act(async () => settle.reject(new DOMException('aborted', 'AbortError')));
    expect(toast.error).not.toHaveBeenCalled();
    expect(push).not.toHaveBeenCalled();
  });

  it('opens nothing when the answer was already on its way at Cancel', async () => {
    show(DOCX);
    const { settle } = await startConversion();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await act(async () => settle.resolve({ pageId: 'new-page' }));
    expect(push).not.toHaveBeenCalled();
    expect(toast.success).not.toHaveBeenCalled();
  });

  it('leaves a second conversion alone when the cancelled one ends', async () => {
    show(DOCX);
    const first = await startConversion();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    const second = await startConversion();
    await act(async () => first.settle.reject(new DOMException('aborted', 'AbortError')));
    expect(second.signal?.aborted).toBe(false);
    expect(screen.getByRole('button', { name: 'Converting...' })).toBeDisabled();
  });

  it('shows why a conversion failed, and keeps the dialog open', async () => {
    show(DOCX);
    const { settle } = await startConversion();
    await act(async () => settle.reject(new Error('The server is busy with other files.')));
    expect(toast.error).toHaveBeenCalledWith('The server is busy with other files.');
    expect(screen.getByRole('button', { name: 'Convert' })).toBeEnabled();
  });
});
