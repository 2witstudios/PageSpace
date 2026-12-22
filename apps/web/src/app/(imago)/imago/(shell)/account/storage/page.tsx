import { getViewer } from '@/imago/lib/auth/get-viewer';
import { AccountStorage } from '@/imago/ui/settings/account-storage/account-storage';

export default async function Page() {
  const viewer = await getViewer();
  return <AccountStorage isAdmin={viewer.role === 'admin'} />;
}
