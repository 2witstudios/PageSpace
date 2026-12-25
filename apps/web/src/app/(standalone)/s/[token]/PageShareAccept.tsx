'use client';

import { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { landSignedIn } from '@/lib/imago/land-signed-in';
import { FullPageLink } from '@/components/auth/FullPageLink';
import { useAuth } from '@/hooks/useAuth';
import { useCSRFToken } from '@/hooks/useCSRFToken';
import type { ShareTokenInfo } from '@pagespace/lib/permissions/share-link-service';
import {
  V3_PRIMARY_BUTTON,
  V3_SECONDARY_BUTTON,
  V3_HEADING,
  V3_BODY,
  V3_SPINNER,
  V3_STRONG,
} from '@/components/auth/auth-v3-styles';

interface PageShareAcceptProps {
  token: string;
  info: ShareTokenInfo;
}

export function PageShareAccept({ token, info }: PageShareAcceptProps) {
  const router = useRouter();
  const { isAuthenticated, isLoading: authLoading } = useAuth();
  const { csrfToken } = useCSRFToken();
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!isAuthenticated || !csrfToken) return;

    const controller = new AbortController();

    async function accept() {
      try {
        const res = await fetch(`/api/share/${token}/accept`, {
          method: 'POST',
          headers: { 'x-csrf-token': csrfToken! },
          credentials: 'include',
          signal: controller.signal,
        });

        if (!res.ok) {
          const body = await res.json().catch(() => ({}));
          setError((body as { error?: string }).error ?? 'Failed to accept. Please try again.');
          return;
        }

        const data = (await res.json()) as { type: string; pageId?: string; driveId?: string; status?: string; message?: string };
        // POL-2: the org requires an Owner or Admin to approve guests; nothing is granted yet, so stay here and say so.
        if (data.status === 'pending_approval') {
          setError(data.message ?? 'Your request is waiting for approval.');
          return;
        }
        // A full page load: Imago has its own root layout (see landSignedIn).
        landSignedIn(`/d/${data.driveId}/files/${data.pageId}`, { router, history: 'push' });
      } catch (err) {
        if ((err as Error).name === 'AbortError') return;
        setError('Something went wrong. Please try again.');
      }
    }

    accept();
    return () => controller.abort();
  }, [isAuthenticated, csrfToken, token, router]);

  if (!authLoading && !isAuthenticated) {
    return (
      <div>
        <h1 className={V3_HEADING}>You’re invited</h1>
        <p className={V3_BODY}>
          Sign in to open <strong className={V3_STRONG}>{info.pageTitle ?? 'this page'}</strong>.
        </p>
        <button
          type="button"
          className={`${V3_PRIMARY_BUTTON} mt-6`}
          onClick={() => router.push(`/auth/signin?next=/s/${token}`)}
        >
          Sign in to continue
        </button>
      </div>
    );
  }

  if (error) {
    return (
      <div>
        <h1 className={V3_HEADING}>Something went wrong</h1>
        <p className={V3_BODY} role="alert">{error}</p>
        <FullPageLink href="/d" className={`${V3_SECONDARY_BUTTON} mt-6`}>
          Go to dashboard
        </FullPageLink>
      </div>
    );
  }

  return (
    <div className="space-y-4">
      <p className={V3_BODY}>
        Opening <strong className={V3_STRONG}>{info.pageTitle ?? 'page'}</strong>…
      </p>
      <div className="flex justify-center">
        <div className={V3_SPINNER} />
      </div>
    </div>
  );
}
