import { getViewer } from '@/imago/lib/auth/get-viewer';
import { AccountOverview } from '@/imago/ui/settings/account-overview/account-overview';

export default async function Page() {
  await getViewer();
  return <AccountOverview />;
}
