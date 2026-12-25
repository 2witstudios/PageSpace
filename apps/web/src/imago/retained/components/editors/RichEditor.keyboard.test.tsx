// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import type { Editor } from '@tiptap/react';

vi.mock('@/imago/retained-adapters/navigation', () => ({ useRouter: () => ({ push: () => {} }) }));

import { CLICK_WAIT_MS, followTapsOutside } from '@/imago/lib/native/tap-outside';
import RichEditor from './RichEditor';

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
// jsdom lays nothing out; the menus measure the text they stand at.
Range.prototype.getClientRects = () => [] as unknown as DOMRectList;
Range.prototype.getBoundingClientRect = () => new DOMRect();

let root: Root;
let unfollow: () => void;
let editor: Editor | null = null;

const wait = (ms: number) => act(() => new Promise<void>((resolve) => setTimeout(resolve, ms)));
const body = () => document.querySelector<HTMLElement>('.ProseMirror');

beforeEach(async () => {
  root = createRoot(document.body.appendChild(document.createElement('div')));
  unfollow = followTapsOutside();
  await act(async () => root.render(<RichEditor value="<p>Read me</p>" onChange={() => {}} onEditorChange={(next) => { editor = next; }} />));
  await wait(100);
  act(() => body()?.focus());
});
afterEach(() => {
  unfollow();
  act(() => root.unmount());
  document.body.innerHTML = '';
  editor = null;
});

/** What WebKit sends for a tap on a button. */
const tap = async (target: Element) => {
  const touch = (type: string) => Object.assign(new Event(type, { bubbles: true, cancelable: true }), {
    touches: type === 'touchstart' ? [{ clientX: 0, clientY: 0 }] : [], changedTouches: [{ clientX: 0, clientY: 0 }],
  });
  act(() => {
    target.dispatchEvent(touch('touchstart'));
    target.dispatchEvent(touch('touchend'));
    for (const type of ['mousedown', 'click']) target.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true }));
  });
  await wait(CLICK_WAIT_MS + 50);
};
const buttonNamed = (name: string) =>
  [...document.querySelectorAll('button')].find((button) => (button.getAttribute('aria-label') ?? button.textContent) === name);

test.each(['Bold', 'Italic', 'Ask'])('tapping %s over selected text keeps the keyboard', async (name) => {
  act(() => void editor?.commands.setTextSelection({ from: 1, to: 5 }));
  await wait(400);
  const button = buttonNamed(name);
  if (button === undefined) throw new Error(`no ${name}`);
  await tap(button);
  expect(document.activeElement).toBe(body());
});

test('picking Heading 1 from the "/" menu keeps the keyboard, ready to type it', async () => {
  act(() => void editor?.chain().setTextSelection(8).insertContent('/').run());
  await wait(400);
  const button = buttonNamed('Heading 1');
  if (button === undefined) throw new Error('no Heading 1');
  await tap(button);
  expect(editor?.isActive('heading', { level: 1 })).toBe(true);
  expect(document.activeElement).toBe(body());
});
