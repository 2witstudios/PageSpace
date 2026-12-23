'use client';

import { useEffect } from 'react';
import { IMAGO_HOME_PATH, movedAddress } from '@pagespace/lib/imago/imago-routes';

/** Loads the Imago screen for the classic address this is mounted at. */
export function LeaveClassic() {
  useEffect(() => {
    const { pathname, search, hash } = window.location;
    window.location.replace(`${movedAddress(pathname, search) ?? IMAGO_HOME_PATH}${hash}`);
  }, []);

  return (
    <p role="status" className="flex min-h-svh items-center justify-center p-6 text-sm text-muted-foreground">
      Opening PageSpace…
    </p>
  );
}
