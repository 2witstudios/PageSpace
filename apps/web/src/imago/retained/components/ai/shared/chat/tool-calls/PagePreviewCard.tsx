import useSWR from 'swr';
import { getPageTypeDisplayName, PageType, pagePresentationPath, pagePresentationResult, type PagePreview } from '@pagespace/lib/client-safe';
import { fetchWithAuth } from '@/imago/retained/lib/auth/auth-fetch';
import Link from '@/imago/retained-adapters/link';
import { useRouteAddress } from '@/imago/ui/frame/drives/use-section-scope';
import { presentationTabPath } from '@/imago/ui/frame/tabs/tabs-model';

async function loadPreview<T>(path: string): Promise<T> {
  const response = await fetchWithAuth(path, { cache: 'no-store' });
  if (!response.ok) throw new Error('Page preview unavailable');
  return response.json() as Promise<T>;
}

export function PagePreviewCard({ output }: { output: unknown }) {
  const result = pagePresentationResult.safeParse(output);
  if (!result.success || result.data.presentation === 'pane') {
    return <p className="my-2 text-sm text-muted-foreground">Page preview unavailable.</p>;
  }
  return <AuthorizedPagePreview pageId={result.data.pageId} tabResult={result.data.presentation === 'tab'} />;
}

function AuthorizedPagePreview({ pageId, tabResult }: { pageId: string; tabResult: boolean }) {
  const address = useRouteAddress();
  const path = `/api/pages/${encodeURIComponent(pageId)}`;
  const { data: page, error, isValidating } = useSWR<PagePreview>(`${path}/preview`, loadPreview);

  if (error || !page || isValidating) {
    return <p className="my-2 text-sm text-muted-foreground" role="status">{isValidating ? 'Loading page preview…' : 'Page preview unavailable.'}</p>;
  }
  const href = presentationTabPath(pagePresentationPath({ driveId: page.driveId, pageId: page.id }), address.split('?')[1] ?? '');
  if (tabResult) {
    return (
      <div className="my-2 rounded-lg border bg-card p-3 text-sm">
        <Link className="font-medium underline break-words" href={href}>
          Open {page.title}
        </Link>
      </div>
    );
  }
  return <PreviewContent page={page} href={href} />;
}

function PreviewContent({ page, href }: { page: PagePreview; href: string }) {
  const { task, children } = page;
  return (
    <article className="my-2 rounded-lg border bg-card p-3 text-sm">
      <div className="text-xs text-muted-foreground">{task ? 'Task' : getPageTypeDisplayName(page.type as PageType)}</div>
      <Link className="font-medium underline break-words" href={href}>
        {page.title}
      </Link>
      {task && (
        <p className="mt-2 text-muted-foreground">
          {task.status} · {task.priority} priority{task.dueDate && ` · Due ${task.dueDate.slice(0, 10)}`}
        </p>
      )}
      {page.excerpt && <p className="mt-2 whitespace-pre-wrap break-words">{page.excerpt}{page.hasMore && '…'}</p>}
      {children.length > 0 && (
        <ul className="mt-2 space-y-2">
          {children.map((item) => (
            <li key={item.id} className="rounded-md border p-2">
              <p className="font-medium break-words">{item.title}</p>
              <p className="text-xs text-muted-foreground">{item.status} · {item.priority} priority</p>
            </li>
          ))}
        </ul>
      )}
    </article>
  );
}
