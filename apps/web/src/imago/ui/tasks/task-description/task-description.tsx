'use client';

// A task's description is its own page's content, the HTML classic's task
// sheet edits. It is parsed into the PageSpace document schema by TipTap and
// drawn by ProseMirror: markup the schema does not know (scripts, handler
// attributes, unsafe links) never reaches the page, and nothing is set as
// raw HTML. It saves on its own, so like classic's sheet it stays read-only
// until the server gives a definite yes to editing the task's page.

import { EditorContent, useEditor } from '@tiptap/react';
import { collabExtensions } from '@pagespace/editor/collab-schema';
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { useSWRConfig } from 'swr';
import { useWriterGuard } from '@/lib/auth/writer';
import { isWrittenOver, keepText, keptTextBefore, peekKeptText, takeKeptText } from '@/lib/documents/kept-text';
import { offerKeptText } from '@/lib/documents/offer-kept-text';
import { useApiClient } from '@/imago/api/swr-provider';
import { savePageContent } from '../task-api/task-api';
import { usePageContent, usePageEditable } from '../use-tasks/use-tasks';
import { taskDescriptionClass, taskDetailMessageClass, taskDetailNoticeClass } from '../task-detail/task-detail-class';
import { createContentSaver } from './content-saver';

type DescriptionEditorProps = { readonly pageId: string; readonly initial: string };

/** The editor, made once per task with the content it opened with. */
function DescriptionEditor({ pageId, initial }: DescriptionEditorProps): ReactNode {
  const client = useApiClient();
  const { mutate } = useSWRConfig();
  // It saves as it is typed: editable only on a definite yes.
  const editable = usePageEditable(pageId) === true;
  const [refusal, setRefusal] = useState<string | null>(null);
  const writerGuard = useWriterGuard();
  // Closed before with text it could not save: that is shown, and saved after all once its writer is back, unless the
  // page has changed since. Then the page is shown, and the text is offered beside it.
  const [{ kept, initiallyStored }] = useState(() => ({ kept: peekKeptText(pageId), initiallyStored: initial }));
  const isRestored = kept !== null && isWrittenOver(kept, initiallyStored);
  const saver = useMemo(
    () =>
      createContentSaver({
        send: async (html) => {
          const dropKeptText = keptTextBefore(pageId);
          await savePageContent(client, pageId, html);
          dropKeptText(html);
          await mutate(['imago:page-content', pageId], html, { revalidate: false });
        },
        initial: initiallyStored,
        writerGuard,
        onResult: (result) => setRefusal(result.ok ? null : result.refusal),
      }),
    [client, mutate, pageId, initiallyStored, writerGuard],
  );
  // Leaving the task saves what was typed since the last pause.
  useEffect(() => {
    const restored = isRestored ? takeKeptText(pageId) : null;
    if (restored) saver.save(restored.text, restored.mayWrite);
    return () => {
      void saver.flush().then(() => {
        const unsaved = saver.unsaved();
        if (unsaved) keepText(pageId, unsaved);
      });
    };
  }, [saver, pageId, isRestored]);
  useEffect(() => {
    if (kept && !isRestored) offerKeptText(pageId, kept);
  }, [kept, isRestored, pageId]);
  const editor = useEditor(
    {
      extensions: collabExtensions(),
      content: isRestored ? kept.text : initiallyStored,
      editable: false,
      immediatelyRender: false,
      // The stylesheet TipTap would inject has no CSP nonce; the class carries what it needs.
      injectCSS: false,
      editorProps: {
        attributes: {
          class: taskDescriptionClass,
          'aria-label': 'Description',
          role: 'textbox',
          'aria-multiline': 'true',
        },
      },
      // Content set while read-only (never by the viewer) is not theirs to save.
      onUpdate: ({ editor: changed }) => {
        if (changed.isEditable) saver.save(changed.getHTML());
      },
      onBlur: () => {
        void saver.flush();
      },
    },
    [saver],
  );
  useEffect(() => {
    editor?.setEditable(editable, false);
  }, [editor, editable]);
  return (
    <>
      <EditorContent editor={editor} />
      {refusal === null ? null : (
        <p role="status" data-description-notice="" className={taskDetailNoticeClass}>
          {refusal}
        </p>
      )}
    </>
  );
}

/** A task's description: loaded once, then edited in place and saved as typing pauses. */
export function TaskDescription({ pageId }: { readonly pageId: string }): ReactNode {
  return <OpenedDescription key={pageId} pageId={pageId} />;
}

function OpenedDescription({ pageId }: { readonly pageId: string }): ReactNode {
  // Text kept from before is compared with what the page holds now, not with what was read earlier.
  const [hasKept] = useState(() => peekKeptText(pageId) !== null);
  const { content, error } = usePageContent(pageId, { isReadAnew: hasKept });
  if (content === undefined) {
    return error === undefined ? (
      <p role="status" className={taskDetailMessageClass}>
        Loading description…
      </p>
    ) : (
      <p role="alert" className={taskDetailMessageClass}>
        Could not load the description.
      </p>
    );
  }
  return <DescriptionEditor pageId={pageId} initial={content} />;
}
