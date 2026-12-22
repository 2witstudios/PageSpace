import RetainedPage from '@/imago/retained/app/settings/backups/[backupId]/snapshot/page';
import type { ComponentProps } from 'react';
import { getViewer } from '@/imago/lib/auth/get-viewer';

export default async function Page(props: ComponentProps<typeof RetainedPage> & object) {
  await getViewer();
  return <RetainedPage {...props} />;
}
