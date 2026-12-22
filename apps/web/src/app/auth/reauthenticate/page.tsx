'use client';

import { useEffect, useRef, useState } from 'react';
import { AuthLayout } from '@/components/auth/AuthLayout';
import { AuthProgressStatus } from '@/components/auth/AuthProgressStatus';
import { FullPageLink } from '@/components/auth/FullPageLink';
import { authPrimaryClass } from '@/components/auth/auth-v3-styles';
import { Button } from '@/components/ui/button';
import { completeEmailedReauthentication } from '@/lib/auth/session-reauthentication';
import { authHomePath } from '@/lib/imago/auth-home';
import { cn } from '@/lib/utils';

type Status = 'running' | 'done' | 'failed';

const COPY = {
  running: { title: 'Confirming it’s you…', lines: [] as string[] },
  done: { title: 'Confirmed', lines: ['Your organization drives are open again.'] },
  failed: {
    title: 'That link could not be used here',
    lines: ['It may have expired, or this browser is not the one that asked for it. Go back to PageSpace and ask for a new one.'],
  },
} as const;

/** Where the emailed "confirm it's you" link lands (D-OW-45): stamps the grant on this browser's session. */
export default function ReauthenticatePage() {
  const [status, setStatus] = useState<Status>('running');
  const started = useRef(false);

  useEffect(() => {
    // Once: the first run takes the single-use grant out of the address bar.
    if (started.current) return;
    started.current = true;
    completeEmailedReauthentication(window.location).then(
      (done) => setStatus(done ? 'done' : 'failed'),
      () => setStatus('failed'),
    );
  }, []);

  return (
    <AuthLayout>
      <AuthProgressStatus
        kind={status}
        title={COPY[status].title}
        lines={[...COPY[status].lines]}
        action={
          status === 'running' ? undefined : (
            <Button asChild className={cn('w-full', authPrimaryClass())}>
              <FullPageLink href={authHomePath()}>Go to PageSpace</FullPageLink>
            </Button>
          )
        }
      />
    </AuthLayout>
  );
}
