'use client';

import { useState, type ReactNode } from 'react';
import { avatarImageClass } from './avatar-class';

export function AvatarPhoto({ src, children }: { readonly src: string | undefined; readonly children: ReactNode }) {
  const [failed, setFailed] = useState(false);
  if (!src || failed) return children;
  // eslint-disable-next-line @next/next/no-img-element -- avatars can come from any origin and use a fixed size.
  return <img src={src} alt="" className={avatarImageClass} onError={() => setFailed(true)} />;
}
