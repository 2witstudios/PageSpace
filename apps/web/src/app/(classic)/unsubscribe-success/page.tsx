import { NOTIFICATION_PREFERENCES_HREF } from '@/lib/notifications/unsubscribe-copy';
import { UnsubscribeSuccessView } from './UnsubscribeSuccessView';

export default function UnsubscribeSuccessPage() {
  return <UnsubscribeSuccessView preferencesHref={NOTIFICATION_PREFERENCES_HREF} />;
}
