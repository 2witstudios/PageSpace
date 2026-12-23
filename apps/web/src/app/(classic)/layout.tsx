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
        {/* Delete what earlier versions' service worker stored. The app registers none now, and
            public/sw.js removes one that is still installed; this is for a browser that has not
            fetched that file yet. */}
        <script
          nonce={nonce}
          dangerouslySetInnerHTML={{
            __html: `
              if ('caches' in window) {
                caches.keys().then(function(names) {
                  return Promise.all(names.map(function(name) {
                    return name.startsWith('pagespace-') ? caches.delete(name) : false;
                  }));
                }).catch(function() {});
              }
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
