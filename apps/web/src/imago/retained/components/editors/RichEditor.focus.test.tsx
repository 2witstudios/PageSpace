// @vitest-environment jsdom
import { act, useState, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import type { Editor } from '@tiptap/react';

vi.mock('@/imago/retained-adapters/navigation', () => ({ useRouter: () => ({ push: () => {} }) }));
// The header's self-task controls load the task; here only its buttons matter.
vi.mock('@/imago/retained/components/layout/middle-content/page-views/task-list/task-tree-context', () => ({ useTaskTree: () => ({ writeMachinery: {} }) }));
vi.mock('@/components/layout/middle-content/page-views/task-list/useSelfTask', () => ({ useSelfTask: () => ({ isAvailable: false, task: null, statusConfigs: [] }) }));

import { useDescriptionFocus } from '@/components/layout/middle-content/page-views/task-list/use-description-focus';
import { TaskListHeader } from '@/imago/retained/components/layout/middle-content/page-views/task-list/TaskListHeader';
import RichEditor from './RichEditor';

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
// jsdom lays nothing out; the selection toolbar measures the selected text.
Range.prototype.getClientRects = () => [] as unknown as DOMRectList;
Range.prototype.getBoundingClientRect = () => new DOMRect();

let host: HTMLElement;
let root: Root;
let composer: HTMLTextAreaElement;
let editor: Editor | null = null;

beforeEach(() => {
  composer = document.body.appendChild(document.createElement('textarea'));
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  document.body.innerHTML = '';
  editor = null;
});

/** Draws, then waits out the timeout and animation frames TipTap mounts and focuses from. */
const show = async (node: ReactNode) => {
  await act(async () => root.render(node));
  await settle();
};
const settle = () => act(() => new Promise<void>((resolve) => setTimeout(resolve, 100)));
const body = () => host.querySelector<HTMLElement>('.ProseMirror');
const doc = (readOnly: boolean) => (
  <RichEditor value="<p>Read me</p>" onChange={() => {}} onEditorChange={(next) => { editor = next; }} readOnly={readOnly} />
);

test.each([['editable', false], ['read-only', true]])('a document that finishes loading (%s) leaves the focus where it is', async (_kind, readOnly) => {
  composer.focus();
  await show(doc(readOnly));
  expect(body()?.textContent).toBe('Read me');
  expect(document.activeElement).toBe(composer);
});

test('focus and cursor carry over when the permission to edit arrives', async () => {
  await show(doc(true));
  act(() => {
    body()?.focus();
    editor?.commands.setTextSelection({ from: 3, to: 5 });
  });
  const before = body();
  await show(doc(false));
  expect(body()).not.toBe(before);
  expect(document.activeElement).toBe(body());
  expect([editor?.state.selection.from, editor?.state.selection.to]).toEqual([3, 5]);
});

test('an editor rebuilt without the focus does not take it', async () => {
  await show(doc(true));
  await show(doc(false));
  expect(document.activeElement).toBe(document.body);
});

test('an editor rebuilt after the viewer moved to another field leaves the focus there', async () => {
  await show(doc(true));
  act(() => body()?.focus());
  act(() => composer.focus());
  await show(doc(false));
  expect(document.activeElement).toBe(composer);
});

/** The task list's header over its description, as TaskListView joins them; the text loads read-only first. */
function TaskList({ loaded }: { readonly loaded: boolean }) {
  const [viewMode, setViewMode] = useState<'table' | 'kanban' | 'editor'>('table');
  const [descriptionOpen, setDescriptionOpen] = useState(false);
  const { focusFrom, ...header } = useDescriptionFocus({ viewMode, setViewMode, descriptionOpen, setDescriptionOpen });
  const text = <RichEditor value="<p>Read me</p>" readOnly={!loaded} focusFrom={focusFrom} />;
  // Editor view is a tree of its own, so its button leaves the page.
  if (viewMode === 'editor') {
    return <section><TaskListHeader pageId="p1" canEdit viewMode={viewMode} onViewModeChange={header.onViewModeChange} />{text}</section>;
  }
  return <div><TaskListHeader pageId="p1" canEdit viewMode={viewMode} descriptionOpen={descriptionOpen} {...header} />{descriptionOpen ? text : null}</div>;
}

const press = async (label: string) => {
  act(() => host.querySelector<HTMLElement>(`[aria-label="${label}"]`)?.click());
  await settle();
};

test.each(['Show description', 'Editor view'])('%s puts the focus in the text once it can be edited', async (label) => {
  await show(<TaskList loaded={false} />);
  await press(label);
  expect(document.activeElement).not.toBe(body());
  await show(<TaskList loaded />);
  expect(body()?.getAttribute('contenteditable')).toBe('true');
  expect(document.activeElement).toBe(body());
});

test.each(['Show description', 'Editor view'])('%s leaves the focus alone when the viewer has moved to another field', async (label) => {
  await show(<TaskList loaded={false} />);
  await press(label);
  act(() => composer.focus());
  await show(<TaskList loaded />);
  expect(document.activeElement).toBe(composer);
});
