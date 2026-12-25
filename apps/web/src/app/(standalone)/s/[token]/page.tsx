import { FullPageLink } from '@/components/auth/FullPageLink';
import { AuthLayout } from '@/components/auth/AuthLayout';
import { resolveShareToken } from '@pagespace/lib/permissions/share-link-service';
import { V3_SECONDARY_BUTTON, V3_HEADING, V3_BODY, V3_ICON_BOX_NEUTRAL } from '@/components/auth/auth-v3-styles';
import { DriveShareAccept } from './DriveShareAccept';
import { PageShareAccept } from './PageShareAccept';

interface ShareLinkPageProps {
  params: Promise<{ token: string }>;
}

export default async function ShareLinkPage({ params }: ShareLinkPageProps) {
  const { token } = await params;
  const info = await resolveShareToken(token);

  if (!info) {
    return (
      <AuthLayout>
        <div>
          <span className={V3_ICON_BOX_NEUTRAL}>
            <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1" />
              <path d="M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1" />
            </svg>
          </span>
          <h1 className={V3_HEADING}>This link is no longer valid</h1>
          <p className={V3_BODY}>
            The link may have expired or been revoked. Ask the person who shared it to send a new one.
          </p>
          <FullPageLink href="/d" className={`${V3_SECONDARY_BUTTON} mt-6`}>
            Go to dashboard
          </FullPageLink>
        </div>
      </AuthLayout>
    );
  }

  if (info.type === 'drive') {
    return (
      <AuthLayout>
        <DriveShareAccept token={token} info={info} />
      </AuthLayout>
    );
  }

  return (
    <AuthLayout>
      <PageShareAccept token={token} info={info} />
    </AuthLayout>
  );
}
