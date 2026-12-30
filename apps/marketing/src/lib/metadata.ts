import type { Metadata } from "next";
import { APP_STORE_ID } from "./app-store";
import { FREE_STARTER_CREDITS_DISPLAY } from "./credits";
import { TIER_PLAN_LIMITS, formatTierBytes } from "@pagespace/lib/billing/subscription-tiers";

const SITE_NAME = "PageSpace";
export const SITE_URL = process.env.NEXT_PUBLIC_MARKETING_URL || "https://pagespace.ai";
const DEFAULT_OG_IMAGE = `${SITE_URL}/og-image.png`;
const TWITTER_HANDLE = "@PageSpaceAI";

export const APP_URL = process.env.NEXT_PUBLIC_APP_URL || "https://pagespace.ai";

/**
 * Canonical one-sentence entity description. Reused verbatim across the home
 * meta description, Organization/WebSite schema, and the hero answer block so
 * AI engines resolve a single, consistent entity (AEO: entity disambiguation).
 */
export const ENTITY_DESCRIPTION =
  "PageSpace is an AI-powered workspace where documents, tasks, channels, spreadsheets, and code live as pages in one tree, and an AI coworker does the actual work across all of them.";

export interface PageMetadata {
  title: string;
  description: string;
  /** Overrides the OG/Twitter description when it should differ from the meta description. */
  ogDescription?: string;
  path?: string;
  image?: string;
  noIndex?: boolean;
  keywords?: string[];
  /** Offer the iPhone app in Safari's smart banner. Never on pages the app itself opens. */
  appBanner?: boolean;
}

/**
 * Generate comprehensive metadata for a marketing page
 */
export function createMetadata({
  title,
  description,
  ogDescription = description,
  path = "",
  image = DEFAULT_OG_IMAGE,
  noIndex = false,
  keywords = [],
  appBanner = false,
}: PageMetadata): Metadata {
  const url = `${SITE_URL}${path}`;
  const ogTitle = path === "" ? title : `${title} | ${SITE_NAME}`;

  return {
    title: path === "" ? { absolute: title } : title,
    description,
    keywords: [
      "PageSpace",
      "AI workspace",
      "unified workspace",
      "AI collaboration",
      "productivity",
      "team collaboration",
      ...keywords,
    ],
    authors: [{ name: "PageSpace" }],
    creator: "PageSpace",
    publisher: "PageSpace",
    robots: noIndex
      ? { index: false, follow: false }
      : { index: true, follow: true },
    ...(appBanner ? { itunes: { appId: APP_STORE_ID } } : {}),
    alternates: {
      canonical: url,
    },
    openGraph: {
      type: "website",
      locale: "en_US",
      url,
      siteName: SITE_NAME,
      title: ogTitle,
      description: ogDescription,
      images: [
        {
          url: image,
          width: 1200,
          height: 630,
          alt: title,
        },
      ],
    },
    twitter: {
      card: "summary_large_image",
      site: TWITTER_HANDLE,
      creator: TWITTER_HANDLE,
      title: ogTitle,
      description: ogDescription,
      images: [image],
    },
  };
}

/**
 * Default site-wide metadata
 */
export const siteMetadata: Metadata = {
  metadataBase: new URL(SITE_URL),
  title: {
    default: "PageSpace - AI-Powered Unified Workspace",
    template: "%s | PageSpace",
  },
  description:
    "Your AI-powered workspace for documents, tasks, calendar, and team collaboration. Work with AI that understands your entire workspace.",
  keywords: [
    "PageSpace",
    "AI workspace",
    "unified workspace",
    "AI collaboration",
    "productivity software",
    "team collaboration",
    "document editor",
    "task management",
    "AI assistant",
    "real-time collaboration",
  ],
  authors: [{ name: "PageSpace" }],
  creator: "PageSpace",
  publisher: "PageSpace",
  robots: {
    index: true,
    follow: true,
    googleBot: {
      index: true,
      follow: true,
      "max-video-preview": -1,
      "max-image-preview": "large",
      "max-snippet": -1,
    },
  },
  icons: {
    icon: [
      { url: "/favicon-16x16.png", sizes: "16x16", type: "image/png" },
      { url: "/favicon-32x32.png", sizes: "32x32", type: "image/png" },
    ],
    apple: "/apple-touch-icon.png",
    shortcut: "/favicon.ico",
  },
  manifest: "/manifest.json",
  // Tells an AI agent reading any marketing page that it may create a PageSpace
  // account of its own, and where the recipe is (served by the web app).
  other: {
    "pagespace-agent-auth": "/auth.md",
  },
  openGraph: {
    type: "website",
    locale: "en_US",
    url: SITE_URL,
    siteName: SITE_NAME,
    title: "PageSpace - AI-Powered Unified Workspace",
    description:
      "Your AI-powered workspace for documents, tasks, calendar, and team collaboration. Work with AI that understands your entire workspace.",
    images: [
      {
        url: DEFAULT_OG_IMAGE,
        width: 1200,
        height: 630,
        alt: "PageSpace - AI-Powered Unified Workspace",
      },
    ],
  },
  twitter: {
    card: "summary_large_image",
    site: TWITTER_HANDLE,
    creator: TWITTER_HANDLE,
    title: "PageSpace - AI-Powered Unified Workspace",
    description:
      "Your AI-powered workspace for documents, tasks, calendar, and team collaboration. Work with AI that understands your entire workspace.",
    images: [DEFAULT_OG_IMAGE],
  },
  category: "technology",
};

export const LEGAL_LAST_UPDATED = "December 25, 2026";

/**
 * Pre-defined metadata for common pages
 */
export const pageMetadata = {
  home: createMetadata({
    title: "The workspace that keeps working",
    // ~155 chars (AEO: 150–160). Trimmed form of ENTITY_DESCRIPTION; the full
    // sentence goes verbatim to OG/Twitter (below) and to the schema.
    description:
      "PageSpace is the AI workspace where docs, tasks, channels, sheets, and code live as pages in one tree — and an AI coworker does the real work across them.",
    ogDescription: ENTITY_DESCRIPTION,
    path: "",
    appBanner: true,
    keywords: ["AI workspace", "AI-powered workspace platform", "AI coworker", "AI agent", "AI that does the work"],
  }),

  pricing: createMetadata({
    title: "Pricing",
    description:
      `Simple, transparent pricing for individuals, teams, and enterprises. Start free with ${formatTierBytes(TIER_PLAN_LIMITS.free.quotaBytes)} storage and ${FREE_STARTER_CREDITS_DISPLAY} credits to get started.`,
    path: "/pricing",
    keywords: ["pricing", "plans", "free tier", "subscription"],
  }),

  downloads: createMetadata({
    title: "Download PageSpace for Mac, Windows, Linux, iOS, Android",
    description:
      "Download PageSpace for your desktop or mobile device. Available for macOS, Windows, Linux, iOS, and Android.",
    path: "/downloads",
    appBanner: true,
    keywords: ["download", "desktop app", "mobile app", "macOS", "Windows", "Linux", "iOS", "Android"],
  }),

  blog: createMetadata({
    title: "Blog",
    description:
      "Latest news, updates, and insights from the PageSpace team. Learn about AI, productivity, and building better workspaces.",
    path: "/blog",
    keywords: ["blog", "news", "updates", "AI", "productivity"],
  }),

  docs: createMetadata({
    title: "Documentation",
    description:
      "PageSpace developer documentation. Learn how to use the API, integrate MCP servers, and extend your workspace.",
    path: "/docs",
    keywords: ["documentation", "API", "developers", "MCP", "integration"],
  }),

  faq: createMetadata({
    title: "FAQ",
    description:
      "Answers about how PageSpace works: AI agents, pricing and plans, permissions, data privacy, integrations, and how to get your team started.",
    path: "/faq",
    keywords: [
      "FAQ",
      "help",
      "support",
      "questions",
      "AI agents",
      "permissions",
      "MCP",
    ],
  }),

  privacy: createMetadata({
    title: "Privacy Policy",
    description:
      "Learn how PageSpace collects, uses, and protects your information in our cloud-based workspace platform.",
    path: "/privacy",
    keywords: ["privacy policy", "data protection", "GDPR", "security"],
  }),

  terms: createMetadata({
    title: "Terms of Service",
    description:
      "Terms of Service for PageSpace, the AI-powered unified workspace platform.",
    path: "/terms",
    keywords: ["terms of service", "terms", "legal", "agreement"],
  }),

  subprocessors: createMetadata({
    title: "Subprocessors",
    description:
      "The third-party subprocessors PageSpace uses to deliver its service, what data they process, and where they're located.",
    path: "/subprocessors",
    keywords: ["subprocessors", "vendors", "data processing", "GDPR", "third parties"],
  }),

  cookies: createMetadata({
    title: "Cookie Policy",
    description:
      "How PageSpace uses cookies and similar technologies, and how to control your preferences.",
    path: "/cookies",
    keywords: ["cookies", "cookie policy", "tracking", "consent", "GDPR"],
  }),

  contact: createMetadata({
    title: "Contact Us",
    description:
      "Get in touch with the PageSpace team. We'd love to hear from you about questions, feedback, or enterprise inquiries.",
    path: "/contact",
    keywords: ["contact", "support", "sales", "help"],
  }),

};
