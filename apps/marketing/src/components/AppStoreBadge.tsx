import { APP_STORE_URL } from "@/lib/app-store";
import { cn } from "@/lib/utils";

/**
 * Apple's own "Download on the App Store" badge, unaltered: black on light
 * grounds and white on dark, 40px tall, with clear space of a quarter of its
 * height. The files sit under `/_marketing/` because that is the only marketing
 * prefix the proxy routes (see HERO_URL_BASE in lib/hero-images.ts). See developer.apple.com/app-store/marketing/guidelines/#section-badges.
 */
export function AppStoreBadge({ className }: { className?: string }) {
  return (
    <a
      href={APP_STORE_URL}
      target="_blank"
      rel="noopener noreferrer"
      aria-label="Download PageSpace on the App Store"
      className={cn("inline-block rounded-lg p-2.5 -m-2.5 outline-none focus-visible:ring-2 focus-visible:ring-ring", className)}
    >
      {/* eslint-disable-next-line @next/next/no-img-element -- an SVG at its own size; nothing for next/image to do */}
      <img src="/_marketing/badges/app-store-black.svg" alt="" width={120} height={40} className="block dark:hidden" />
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img src="/_marketing/badges/app-store-white.svg" alt="" width={120} height={40} className="hidden dark:block" />
    </a>
  );
}
