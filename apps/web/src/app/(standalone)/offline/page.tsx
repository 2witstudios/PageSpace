import { Metadata } from 'next';
import { WifiOff } from 'lucide-react';
import { AuthLayout } from '@/components/auth/AuthLayout';
import { V3_BODY, V3_HEADING, V3_ICON_BOX_NEUTRAL } from '@/components/auth/auth-v3-styles';
import { RefreshButton } from './refresh-button';

export const metadata: Metadata = {
  title: 'Offline',
  description: 'You are currently offline',
};

export default function OfflinePage() {
  return (
    <AuthLayout>
      <div className="flex flex-col">
        <span className={V3_ICON_BOX_NEUTRAL}>
          <WifiOff className="size-[22px]" aria-hidden="true" />
        </span>
        <h1 className={V3_HEADING}>You&apos;re offline</h1>
        <p className={V3_BODY}>Check your internet connection and try again.</p>
        <div className="mt-[26px]">
          <RefreshButton />
        </div>
      </div>
    </AuthLayout>
  );
}
