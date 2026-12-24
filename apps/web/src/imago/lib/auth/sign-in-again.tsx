'use client';

import type { ReactNode } from 'react';
import { renderButton } from '@/imago/ui/components/button/button.render';
import { notFoundClass, notFoundDetailClass, notFoundTitleClass } from '@/imago/ui/frame/not-found/not-found-class';

/** Loaded on the click: classic's chat reads the page viewer too, and needs none of sign-out. */
const signOut = () => void import('./browser-sign-out').then(({ signOutOfBrowser }) => signOutOfBrowser());

/** In place of a page that keeps being loaded for someone other than who is signed in. */
export function SignInAgain(): ReactNode {
  return (
    <main className="h-dvh">
      <div role="alert" className={notFoundClass}>
        <h1 className={notFoundTitleClass}>Sign in again</h1>
        <p className={notFoundDetailClass}>This page was opened for a different account than the one signed in now.</p>
        {renderButton({ variant: 'primary', onClick: signOut, children: 'Sign in again' })}
      </div>
    </main>
  );
}
