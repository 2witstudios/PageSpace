'use client';

import type { ReactNode } from 'react';
import { PushTapHandler } from '@/imago/lib/native/push/push-taps';
import Link from '@/imago/routing/link';
import { renderButton } from '@/imago/ui/components/button/button.render';
import {
  notFoundClass,
  notFoundDetailClass,
  notFoundLinkClass,
  notFoundTitleClass,
} from '@/imago/ui/frame/not-found/not-found-class';

const REPORT_URL = 'https://github.com/2witstudios/PageSpace/issues';

/** An address nothing claims, for signed-in and signed-out visitors alike: the ways on, and where to report it. */
export default function NotFoundPage(): ReactNode {
  return (
    <main className="h-dvh">
      {/* The shell has its own; here a tapped notification would otherwise open nothing. */}
      <PushTapHandler />
      <div className={notFoundClass} data-not-found="">
        <h1 className={notFoundTitleClass}>Page not found</h1>
        <p className={notFoundDetailClass}>The page you are looking for does not exist, or has been moved.</p>
        <div className="flex items-center gap-4 py-2">
          {/* Not prefetched: /d only redirects, and a signed-out visitor goes through sign-in. */}
          <Link href="/" prefetch={false} className={notFoundLinkClass}>Go to PageSpace</Link>
          {renderButton({ variant: 'secondary', onClick: () => window.history.back(), children: 'Go back' })}
        </div>
        <p className={notFoundDetailClass}>
          If this looks like a mistake, please{' '}
          <a href={REPORT_URL} target="_blank" rel="noopener noreferrer" className={notFoundLinkClass}>report it</a>.
        </p>
      </div>
    </main>
  );
}
