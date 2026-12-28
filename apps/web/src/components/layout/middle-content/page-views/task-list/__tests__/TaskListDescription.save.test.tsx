// @vitest-environment jsdom
import '@/test/imago-setup';
import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, act, cleanup } from '@testing-library/react';
import { useDocumentManagerStore } from '@/stores/useDocumentManagerStore';
import { useEditingStore } from '@/stores/useEditingStore';

/** The description over the real useDocument and stores: only the network and the editor are stand-ins. */

vi.mock('@/lib/auth/auth-fetch', () => ({ fetchWithAuth: vi.fn() }));
vi.mock('@/hooks/useSocket', () => ({ useSocket: () => null }));
vi.mock('sonner', () => ({ toast: { error: vi.fn() } }));
vi.mock('@/components/layout/middle-content/page-views/document/DocumentConflictGate', () => ({
  default: ({ conflict }: { conflict?: { remoteContent: string } }) =>
    conflict ? <div role="alertdialog">{conflict.remoteContent}</div> : null,
}));
vi.mock('next/dynamic', () => ({
  default: () =>
    function RichEditorStub({ value, readOnly, onChange }: { value: string; readOnly: boolean; onChange: (html: string) => void }) {
      return <textarea aria-label="description" value={value} readOnly={readOnly} onChange={(e) => onChange(e.target.value)} />;
    },
}));

import { fetchWithAuth } from '@/lib/auth/auth-fetch';
import { TaskListDescriptionContent } from '@/components/layout/middle-content/page-views/task-list/TaskListDescription';

const answer = (body: Record<string, unknown>, status = 200) =>
  ({ ok: status < 400, status, json: () => Promise.resolve(body) }) as Response;

/** A server that checks revisions as page-mutation-service does: no revision sent, no check. */
const server = { content: '', contentRevision: 0 };
const patches: Record<string, unknown>[] = [];

const editors = () => screen.getAllByLabelText('description') as HTMLTextAreaElement[];
const type = (text: string) => fireEvent.change(editors()[0], { target: { value: text } });
const autosave = () => act(async () => { await vi.advanceTimersByTimeAsync(1100); });

describe('TaskListDescriptionContent saves', () => {
  let pageId: string;
  let sequence = 0;

  beforeEach(() => {
    vi.useFakeTimers();
    sequence += 1;
    pageId = `list-${sequence}`;
    patches.length = 0;
    useDocumentManagerStore.getState().clearAllDocuments();
    useEditingStore.getState().clearAllSessions();
    vi.mocked(fetchWithAuth).mockReset().mockImplementation(async (_url, init) => {
      if (init?.method !== 'PATCH') return answer({ id: pageId, contentMode: 'html', ...server });
      const body = JSON.parse(String(init.body)) as { content: string; expectedContentRevision?: number };
      patches.push(body);
      if (body.expectedContentRevision !== undefined && body.expectedContentRevision !== server.contentRevision) {
        return answer({
          error: 'Conflict',
          currentContentRevision: server.contentRevision,
          expectedContentRevision: body.expectedContentRevision,
        }, 409);
      }
      server.content = body.content;
      server.contentRevision += 1;
      return answer({ contentRevision: server.contentRevision });
    });
  });

  afterEach(async () => {
    cleanup();
    await vi.runAllTimersAsync();
    vi.useRealTimers();
  });

  it('sends the revision read with the seeded content on the first save', async () => {
    Object.assign(server, { content: 'start', contentRevision: 4 });
    render(<TaskListDescriptionContent pageId={pageId} canEdit page={{ content: 'start', contentRevision: 4 }} />);

    type('start and more');
    await autosave();

    expect(patches).toEqual([expect.objectContaining({ content: 'start and more', expectedContentRevision: 4 })]);
    expect(server.content).toBe('start and more');
  });

  it('stops on a conflict when the seed is stale, keeping both texts', async () => {
    Object.assign(server, { content: 'theirs', contentRevision: 5 });
    render(<TaskListDescriptionContent pageId={pageId} canEdit page={{ content: 'start', contentRevision: 4 }} />);

    type('mine');
    await autosave();

    expect(patches).toEqual([expect.objectContaining({ content: 'mine', expectedContentRevision: 4 })]);
    expect(server.content).toBe('theirs');
    expect(editors()[0].value).toBe('mine');
    expect(screen.getByRole('alertdialog').textContent).toBe('theirs');
  });

  it('fetches content and revision before it can be edited when the page has no revision', async () => {
    Object.assign(server, { content: 'theirs', contentRevision: 5 });
    render(<TaskListDescriptionContent pageId={pageId} canEdit page={{ content: 'start' }} />);
    expect(editors()[0].readOnly).toBe(true);

    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(editors()[0].readOnly).toBe(false);
    expect(editors()[0].value).toBe('theirs');

    type('theirs and mine');
    await autosave();
    expect(patches).toEqual([expect.objectContaining({ content: 'theirs and mine', expectedContentRevision: 5 })]);
  });

  it('keeps the editing session of one pane when the other pane on the list unmounts', () => {
    Object.assign(server, { content: 'start', contentRevision: 4 });
    const description = (key: string) => (
      <TaskListDescriptionContent key={key} pageId={pageId} canEdit page={{ content: 'start', contentRevision: 4 }} />
    );
    const { rerender } = render(<>{description('a')}{description('b')}</>);
    type('typing');
    expect(useEditingStore.getState().getSessionCount()).toBe(2);

    rerender(<>{description('a')}</>);

    expect(editors()).toHaveLength(1);
    expect(useEditingStore.getState().getSessionCount()).toBe(1);
    expect(useEditingStore.getState().isAnyEditing()).toBe(true);
  });
});
