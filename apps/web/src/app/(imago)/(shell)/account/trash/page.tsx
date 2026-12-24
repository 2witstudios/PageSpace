import { getViewer } from '@/imago/lib/auth/get-viewer';
import { AccountTrash } from '@/imago/ui/settings/account-trash/account-trash';

export default async function Page() {
  const viewer = await getViewer();
  return <AccountTrash viewerId={viewer.userId} />;
}
