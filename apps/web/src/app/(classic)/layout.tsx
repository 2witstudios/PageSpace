import type { Metadata } from "next";
import { cookies } from "next/headers";
import { connection } from "next/server";
import { Geist, Geist_Mono } from "next/font/google";
import "../globals.css";
import "@/styles/editor-readonly.css";
import { ThemeProvider } from "@/components/providers/ThemeProvider";
import { THEME_COOKIE_NAME } from "@/lib/theme-cookie";
import ClientTrackingProvider from "@/components/providers/ClientTrackingProvider";
import { DeepLinkHandler } from "@/components/DeepLinkHandler";
import { TimezoneSync } from "@/components/providers/TimezoneSync";
import ConsentProvider from "@/components/providers/ConsentProvider";
import { Toaster } from "@/components/ui/sonner";
import { getDeploymentMode } from "@pagespace/lib/deployment-mode";
import { getRequestNonce } from "@/lib/request-nonce";
import { POINTER_CAPABILITY_SCRIPT } from "@/lib/pointer-capability";

const geistSans = Geist({
  variable: "--font-geist-sans",
  subsets: ["latin"],
});

const geistMono = Geist_Mono({
  variable: "--font-geist-mono",
  subsets: ["latin"],
});

export const metadata: Metadata = {
  metadataBase: new URL('https://pagespace.ai'),
  robots: { index: false, follow: false },
  title: {
    default: "PageSpace - AI-Powered Workspace",
    template: "%s | PageSpace"
  },
  description: "A unified workspace combining documents, collaborative channels, and AI agents. Built for creators, teams, and businesses.",
  keywords: ["workspace", "AI workspace", "collaborative workspace", "team collaboration", "AI agents", "document management"],
  authors: [{ name: "PageSpace" }],
  creator: "PageSpace",
  icons: {
    icon: [
      { url: "/favicon.ico", sizes: "any", type: "image/x-icon" },
      { url: "/favicon-16x16.png", sizes: "16x16", type: "image/png" },
      { url: "/favicon-32x32.png", sizes: "32x32", type: "image/png" },
    ],
    apple: "/apple-touch-icon.png",
  },
  manifest: '/manifest.json',
  appleWebApp: {
    capable: true,
    statusBarStyle: 'black-translucent',
    title: 'PageSpace',
  },
  openGraph: {
    type: 'website',
    locale: 'en_US',
    url: 'https://pagespace.ai',
    siteName: 'PageSpace',
  },
  twitter: {
    card: 'summary_large_image',
    creator: '@pagespace',
  },
  other: {
    'mobile-web-app-capable': 'yes',
  },
};

export const viewport = {
  width: 'device-width',
  initialScale: 1,
  maximumScale: 1,
  userScalable: false,
  viewportFit: 'cover',
};

export default async function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  // Force dynamic rendering for CSP nonce support
  // Per Next.js 15 requirements: nonces require fresh generation per request
  await connection();

  const nonce = await getRequestNonce();

  // Resolve the initial theme from the cookie server-side so the very first
  // render (and next-themes' pre-hydration script, via defaultTheme) already
  // agrees with it. Previously this only happened client-side, after mount —
  // a real post-paint theme switch that mobile WebKit doesn't always repaint
  // cleanly on `backdrop-filter` surfaces like the navbar (issues #1155, #1202).
  const cookieStore = await cookies();
  const themeCookie = cookieStore.get(THEME_COOKIE_NAME)?.value;
  const initialTheme =
    themeCookie === "dark" || themeCookie === "light" ? themeCookie : undefined;

  return (
    <html
      lang="en"
      suppressHydrationWarning
      data-deployment-mode={getDeploymentMode()}
      className={initialTheme === "dark" ? "dark" : undefined}
    >
      <body
        className={`${geistSans.variable} ${geistMono.variable} antialiased`}
      >
        {/* Stamp data-pointer="coarse" on <html> before first paint so the
            unlayered touch rules in globals.css apply without a flash of hidden
            controls. Emitted only client-side: the server renders no attribute,
            so desktop SSR output is unchanged. <html> carries
            suppressHydrationWarning, so the pre-paint mutation is free. */}
        <script
          nonce={nonce}
          dangerouslySetInnerHTML={{ __html: POINTER_CAPABILITY_SCRIPT }}
        />
        {/* Set webpack nonce for dynamically loaded chunks (next/dynamic) */}
        <script
          nonce={nonce}
          dangerouslySetInnerHTML={{
            __html: `__webpack_nonce__ = ${JSON.stringify(nonce)};`,
          }}
        />
        {/* Register the service worker, which keeps the app's icons (skip in Electron — persistent
            profile + cache-first strategy causes stale chunks after web deploys) */}
        <script
          nonce={nonce}
          dangerouslySetInnerHTML={{
            __html: `
              (function() {
                if (!('serviceWorker' in navigator)) {
                  return;
                }

                async function unregisterServiceWorkersForDesktop() {
                  try {
                    const registrations = await navigator.serviceWorker.getRegistrations();
                    await Promise.all(
                      registrations.map(function(registration) {
                        return registration.unregister();
                      })
                    );

                    if ('caches' in window) {
                      const cacheNames = await caches.keys();
                      var pagespaceCaches = cacheNames.filter(function(name) {
                        return name.startsWith('pagespace-');
                      });
                      await Promise.all(
                        pagespaceCaches.map(function(name) {
                          return caches.delete(name);
                        })
                      );
                    }
                  } catch (err) {
                    console.log('Desktop mode: failed to clean service workers:', err);
                  }
                }

                // The worker does this too (sw.js, whose cache name this keeps). Here for a browser
                // that still runs an earlier one, which stored more than public files.
                async function deleteOldCaches() {
                  if (!('caches' in window)) return;
                  const names = await caches.keys();
                  await Promise.all(names.map(function(name) {
                    return name.startsWith('pagespace-') && name !== 'pagespace-static-v4' ? caches.delete(name) : null;
                  }));
                }

                function setupServiceWorker() {
                  var isDesktop = !!(window.electron && window.electron.isDesktop);

                  if (isDesktop) {
                    unregisterServiceWorkersForDesktop();
                    return;
                  }

                  deleteOldCaches().catch(function() {});
                  navigator.serviceWorker.register('/sw.js').catch(function(err) {
                    console.log('ServiceWorker registration failed:', err);
                  });
                }

                if (document.readyState === 'complete') {
                  setupServiceWorker();
                  return;
                }

                window.addEventListener('load', setupServiceWorker, { once: true });
              })();
            `,
          }}
        />
        <ThemeProvider
          attribute="class"
          defaultTheme={initialTheme ?? "system"}
          enableSystem
          disableTransitionOnChange
          // Without the nonce, the enforced CSP (nonce + strict-dynamic, see
          // security-headers.ts) blocks next-themes' inline pre-hydration
          // script in production — theme would only apply after hydration,
          // recreating the late post-paint switch this PR removes.
          nonce={nonce}
        >
          <ClientTrackingProvider />
          {/* Root, not the dashboard layout: a signed-out `/dashboard` is
              rewritten to `/auth/signin`, and an invite tap is very often
              signed out — mounted any lower, the launch URL is never read. */}
          <DeepLinkHandler />
          <TimezoneSync />
          {children}
          <ConsentProvider />
          <Toaster position="top-right" />
        </ThemeProvider>
      </body>
    </html>
  );
}
