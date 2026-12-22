import type { ReactNode } from 'react';
import { getViewer } from '@/imago/lib/auth/get-viewer';
import { FileObject } from '@/imago/ui/files/file-object/file-object';
import { PageObject } from '@/imago/ui/files/page-object/page-object';
import { PageView } from '@/imago/ui/files/page-view/page-view';

type Props = { readonly params: Promise<{ driveId: string; pageId: string }> };

/**
 * Stage 3: tree, the open page and the fixed chat. The route renders only the
 * object slot's content, behind the gate that draws not-found for an id that
 * names no page of this drive the viewer can open: a folder opens in the
 * folder browser, a page imago has no view for (a sheet, canvas, code page,
 * file, task list or agent) hands off to classic, and an agent to the chat,
 * and any other page opens in its own view.
 */
export default async function Page({ params }: Props): Promise<ReactNode> {
  const [{ driveId, pageId }] = await Promise.all([params, getViewer()]);
  return (
    <PageObject driveId={driveId} pageId={pageId}>
      <FileObject driveId={driveId} pageId={pageId}>
          <PageView driveId={driveId} pageId={pageId} />
      </FileObject>
    </PageObject>
  );
}
