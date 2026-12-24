// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, test, vi } from 'vitest';

vi.mock('@/imago/retained-adapters/navigation', () => ({ useRouter: () => ({ push: () => {} }) }));

import RichEditor from './RichEditor';

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let unmount = () => {};
afterEach(() => {
  unmount();
  document.body.innerHTML = '';
});

test.each([['editable', false], ['read-only', true]])('a document that finishes loading (%s) leaves the focus where it is', async (_kind, readOnly) => {
  const composer = document.body.appendChild(document.createElement('textarea'));
  composer.focus();
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  unmount = () => act(() => root.unmount());

  await act(async () => root.render(<RichEditor value="<p>Read me</p>" onChange={() => {}} readOnly={readOnly} />));
  await vi.waitFor(() => expect(host.querySelector('.ProseMirror')?.textContent).toBe('Read me'));
  // TipTap focuses from a timeout and then an animation frame.
  await act(() => new Promise((resolve) => setTimeout(resolve, 100)));

  expect(document.activeElement).toBe(composer);
});
