import type { Metadata, Viewport } from 'next';
import { cookies } from 'next/headers';
import { connection } from 'next/server';
import { notFound } from 'next/navigation';
import { Geist, Geist_Mono } from 'next/font/google';
import { getRequestNonce } from '@/lib/request-nonce';
import { NATIVE_PREPAINT_SCRIPT } from '@/imago/lib/native/native-prepaint';
import { NativeBootstrap } from '@/imago/lib/native/native-bootstrap';
import { getDeploymentMode } from '@pagespace/lib/deployment-mode';
import { isImagoServed } from '@pagespace/lib/imago/imago-routes';
import { ImagoSWRProvider } from '@/imago/api/swr-provider';
import { RealtimeProvider } from '@/imago/realtime/realtime-provider';
import {
  THEME_COOKIE_NAME,
  parseThemePreference,
} from '@/imago/lib/theme/theme-preference';
import { ThemeProvider } from '@/imago/lib/theme/theme-provider';
import { TEXT_SIZE_COOKIE_NAME, parseTextSize } from '@/imago/lib/text-size/text-size-preference';
import { TextSizeProvider } from '@/imago/lib/text-size/text-size-provider';
import './globals.css';
import '@/imago/retained-adapters/retained.generated.css';

// Self-hosted by next/font: served same-origin, so the CSP needs no font host.
const sans = Geist({
  variable: '--font-face-sans',
  subsets: ['latin'],
  display: 'swap',
});

const mono = Geist_Mono({
  variable: '--font-face-mono',
  subsets: ['latin'],
  display: 'swap',
});

export const metadata: Metadata = {
  title: { default: 'Imago', template: '%s · Imago' },
  robots: { index: false, follow: false },
};

// viewport-fit=cover draws under the notch and home indicator so env(safe-area-inset-*) reports
// them (the phone shell pads itself by them). No maximum-scale: users must be able to zoom any
// page. iOS focus zoom is avoided instead by 16px text fields on touch screens (globals.css).
// interactive-widget=resizes-content lets the on-screen keyboard shrink the layout viewport, so
// 100dvh ends at the keyboard in Chrome and Firefox on Android. iOS (Safari and the Capacitor app)
// ignores it; there the shell follows visualViewport instead (useKeyboardFrame).
export const viewport: Viewport = {
  width: 'device-width',
  initialScale: 1,
  viewportFit: 'cover',
  interactiveWidget: 'resizes-content',
};

export default async function RootLayout({
  children,
}: Readonly<{ children: React.ReactNode }>) {
  // The nonce CSP needs dynamic rendering: a page prerendered at build time
  // carries no request nonce, and the CSP would block every framework script.
  await connection();
  // Middleware answers 404 while imago is off, but router prefetches skip
  // middleware (see its matcher); this keeps every page behind the flag too.
  if (!isImagoServed()) notFound();
  const nonce = await getRequestNonce();
  // The served HTML carries the viewer's theme: data-theme selects
  // color-scheme in globals.css, so the first paint is already right and no
  // script has to correct it.
  const jar = await cookies();
  const theme = parseThemePreference(jar.get(THEME_COOKIE_NAME)?.value);
  // The text-size setting, likewise: data-text-size scales the root font size
  // in globals.css, so the first paint is already at the viewer's size.
  const textSize = parseTextSize(jar.get(TEXT_SIZE_COOKIE_NAME)?.value);

  return (
    // suppressHydrationWarning: the pre-paint script below adds data-pointer and capacitor-ios to
    // <html> before React hydrates it, on purpose; React never reconciles them away.
    <html
      lang="en"
      suppressHydrationWarning
      data-deployment-mode={getDeploymentMode()}
      data-theme={theme}
      data-text-size={textSize}
      className={`${sans.variable} ${mono.variable}`}
    >
      <body>
        {/* Before first paint, on <html>: data-pointer="coarse" on touch screens (the retained
            touch: variant and the reveal-on-touch backstop read it, and desktop-class iPad hides
            from (pointer: coarse)), and capacitor-ios in the iOS app. Classic does the same from
            its root layout; it carries the request nonce, as the nonce CSP requires. */}
        <script nonce={nonce} dangerouslySetInnerHTML={{ __html: NATIVE_PREPAINT_SCRIPT }} />
        {/* Set webpack nonce for dynamically loaded chunks (next/dynamic) */}
        <script
          nonce={nonce}
          dangerouslySetInnerHTML={{
            __html: `__webpack_nonce__ = ${JSON.stringify(nonce)};`,
          }}
        />
        {/* One SWR cache and one realtime socket for the whole app; the shell
            layout never remounts. Every imago page is behind the session
            middleware, so the tab is signed in when the socket connects.
            The theme provider starts from the same cookie as data-theme, so
            the switcher hydrates on the theme the page was served with; the
            text-size provider does the same with data-text-size. */}
        <ImagoSWRProvider>
          <RealtimeProvider>
            <ThemeProvider initialPreference={theme}>
              <TextSizeProvider initialSize={textSize}>
                {/* The native app's push, universal links and app badge (classic's layouts). */}
                <NativeBootstrap>{children}</NativeBootstrap>
              </TextSizeProvider>
            </ThemeProvider>
          </RealtimeProvider>
        </ImagoSWRProvider>
      </body>
    </html>
  );
}
