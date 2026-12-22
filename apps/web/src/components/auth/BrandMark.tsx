import Image from 'next/image';
// Bundled rather than linked from /public: middleware sends signed-out requests for /public
// images to sign-in, and /_next/static is exempt (and cached by the service worker for /offline).
import brandMark from '../../../public/android-chrome-192x192.png';

/** The PageSpace app icon, the same file the marketing site's header shows. */
export function BrandMark({ className }: { className?: string }) {
  return <Image src={brandMark} alt="PageSpace" width={36} height={36} unoptimized priority className={className} />;
}
