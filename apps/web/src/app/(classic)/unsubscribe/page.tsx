import { NOTIFICATION_PREFERENCES_HREF } from '@/lib/notifications/unsubscribe-copy';
import { UnsubscribeView } from './UnsubscribeView';

export default function UnsubscribePage() {
  return <UnsubscribeView preferencesHref={NOTIFICATION_PREFERENCES_HREF} />;
}
