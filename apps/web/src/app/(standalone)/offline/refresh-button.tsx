'use client';

import { RefreshCw } from 'lucide-react';
import { V3_SECONDARY_BUTTON } from '@/components/auth/auth-v3-styles';

export function RefreshButton() {
  return (
    <button
      onClick={() => window.location.reload()}
      className={V3_SECONDARY_BUTTON}
    >
      <RefreshCw className="h-4 w-4" />
      Try again
    </button>
  );
}
