import { connection } from 'next/server';
import { isImagoServed } from '@pagespace/lib/imago/imago-routes';
import { getNotificationPreferencesHref } from '@/lib/notifications/unsubscribe-copy';
import { UnsubscribeView } from './UnsubscribeView';

/**
 * Rendered per request, because where "manage preferences" leads depends on the runtime
 * IMAGO_ENABLED: tenants run the same image as cloud but serve no Imago.
 */
export default async function UnsubscribePage() {
  await connection();
  return <UnsubscribeView preferencesHref={getNotificationPreferencesHref(isImagoServed())} />;
}
