import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const toast = vi.hoisted(() => ({ loading: vi.fn(), dismiss: vi.fn() }));
vi.mock('sonner', () => ({ toast }));

import { withUploadToast, type UploadOptions } from '../upload-progress';

const leaving = () => {
  const event = new Event('beforeunload', { cancelable: true });
  window.dispatchEvent(event);
  return event.defaultPrevented;
};

/** An upload the test drives by hand. */
function controlled() {
  let options!: Required<UploadOptions>;
  let finish!: () => void;
  const work = withUploadToast('film.mp4', (given) => {
    options = given;
    return new Promise<string>((resolve) => { finish = () => resolve('page'); });
  });
  return { work, options, finish };
}

beforeEach(() => {
  vi.useFakeTimers();
  toast.loading.mockReset().mockReturnValue('t1');
  toast.dismiss.mockReset();
});
afterEach(() => vi.useRealTimers());

describe('withUploadToast', () => {
  it('shows nothing for an upload that is quickly done', async () => {
    expect(await withUploadToast('a.txt', async () => 'page')).toBe('page');
    await vi.advanceTimersByTimeAsync(5000);
    expect(toast.loading).not.toHaveBeenCalled();
  });

  it('follows a long one in one toast and removes it at the end', async () => {
    const upload = controlled();
    upload.options.onProgress({ phase: 'uploading', percent: 12 });
    await vi.advanceTimersByTimeAsync(1000);
    expect(toast.loading).toHaveBeenLastCalledWith('Uploading 12%', expect.objectContaining({ description: 'film.mp4' }));
    upload.options.onProgress({ phase: 'uploading', percent: 12 });
    expect(toast.loading).toHaveBeenCalledTimes(1);
    upload.options.onProgress({ phase: 'checking' });
    expect(toast.loading).toHaveBeenLastCalledWith('Checking file…', expect.objectContaining({ id: 't1' }));
    upload.finish();
    await upload.work;
    expect(toast.dismiss).toHaveBeenCalledWith('t1');
  });

  it('its Cancel button aborts the upload', async () => {
    const upload = controlled();
    await vi.advanceTimersByTimeAsync(1000);
    toast.loading.mock.calls[0][1].action.onClick();
    expect(upload.options.signal.aborted).toBe(true);
    upload.finish();
    await upload.work;
  });

  it('asks before the page is left until every file is sent, and not while one is only being checked', async () => {
    const [a, b] = [controlled(), controlled()];
    expect(leaving()).toBe(true);
    a.options.onProgress({ phase: 'checking' });
    expect(leaving()).toBe(true);
    b.finish();
    await b.work;
    expect(leaving()).toBe(false);
    a.finish();
    await a.work;
    expect(leaving()).toBe(false);
  });
});
