import RetainedPage from '@/imago/retained/app/settings/agent-accounts/page';
import type { ComponentProps } from 'react';
import { getViewer } from '@/imago/lib/auth/get-viewer';

/** Agent accounts open inside Imago: the panel reads Google's `?agentAccount=` outcome itself. */
export default async function Page(props: ComponentProps<typeof RetainedPage> & object) {
  await getViewer();
  return <RetainedPage {...props} />;
}
