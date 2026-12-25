'use client';

import { Suspense } from 'react';
import { useSearchParams } from 'next/navigation';
import Link from 'next/link';
import { CheckCircle2, Loader2 } from 'lucide-react';
import { AuthLayout } from '@/components/auth/AuthLayout';
import {
  V3_BODY,
  V3_HEADING,
  V3_ICON_BOX_SUCCESS,
  V3_PRIMARY_BUTTON,
  V3_SECONDARY_BUTTON,
} from '@/components/auth/auth-v3-styles';
import { NOTIFICATION_TYPE_LABELS } from '@/lib/notifications/unsubscribe-copy';

function UnsubscribeContent({ preferencesHref }: { readonly preferencesHref: string }) {
  const searchParams = useSearchParams();
  const notificationType = searchParams.get('type') || 'unknown';
  const label = NOTIFICATION_TYPE_LABELS[notificationType] || 'this notification type';

  return (
    <div className="flex flex-col">
      <span className={V3_ICON_BOX_SUCCESS}>
        <CheckCircle2 className="size-[22px]" aria-hidden="true" />
      </span>
      <h1 className={V3_HEADING}>Unsubscribed Successfully</h1>
      <p className={V3_BODY}>
        You&apos;ve been unsubscribed from <strong>{label}</strong> email notifications.
      </p>
      <p className="mt-4 rounded-[10px] border border-primary/20 bg-primary-soft p-3.5 text-sm leading-[1.55] text-foreground">
        You&apos;ll still receive these notifications within PageSpace, but we won&apos;t send them to your email.
      </p>
      <div className="mt-6 flex flex-col gap-3">
        <Link href={preferencesHref} className={`${V3_PRIMARY_BUTTON} no-underline`}>
          Manage All Preferences
        </Link>
        <Link href="/d" className={`${V3_SECONDARY_BUTTON} no-underline`}>
          Return to PageSpace
        </Link>
      </div>
    </div>
  );
}

/** The unsubscribe confirmation; `preferencesHref` is decided on the server. */
export function UnsubscribeSuccessView({ preferencesHref }: { readonly preferencesHref: string }) {
  return (
    <AuthLayout>
      <Suspense
        fallback={
          <div className="flex items-center justify-center py-8">
            <Loader2 className="h-8 w-8 animate-spin text-auth-link" />
          </div>
        }
      >
        <UnsubscribeContent preferencesHref={preferencesHref} />
      </Suspense>
    </AuthLayout>
  );
}
