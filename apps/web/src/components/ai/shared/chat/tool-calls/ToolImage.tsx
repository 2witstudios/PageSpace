import React from 'react';

const SHOWABLE_IMAGE = /^image\/(png|jpeg|gif|webp)$/;

/** An image a tool returned as base64. Null when there is none to show, or it is not an image type we draw. */
export function toolImage(base64: unknown, mediaType: unknown, alt: string): React.ReactElement | null {
  if (typeof base64 !== 'string' || base64 === '' || typeof mediaType !== 'string' || !SHOWABLE_IMAGE.test(mediaType)) return null;
  // eslint-disable-next-line @next/next/no-img-element -- inline bytes: there is no URL to optimize
  return <img src={`data:${mediaType};base64,${base64}`} alt={alt} className="max-h-[400px] max-w-full rounded border" />;
}
