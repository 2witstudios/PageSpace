import { getViewer } from '@/imago/lib/auth/get-viewer';
import NotificationsPage from '@/imago/retained/components/notifications/notifications-page';

export default async function Page() {
  await getViewer();
  return <NotificationsPage />;
}
