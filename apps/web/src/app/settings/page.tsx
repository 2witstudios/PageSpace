"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useMCP } from "@/hooks/useMCP";
import { useAuth } from "@/hooks/useAuth";
import { useAuthStore } from "@/stores/useAuthStore";
import { useBillingVisibility } from "@/hooks/useBillingVisibility";
import { useCapacitor } from "@/hooks/useCapacitor";
import { Button } from "@/components/ui/button";
import { User, Plug2, Key, ArrowLeft, CreditCard, Bell, Shield, Keyboard, Sparkles, Eye, Cable, Calendar, Scale, HardDrive, SlashSquare, Coins, Cookie, FileText, Lock, KeyRound, Laptop, Bot } from "lucide-react";
import { SettingsRow, type SettingsItem } from "./SettingsRow";
import { MarketingLink } from "@/components/ui/MarketingLink";
import { filterSettingsItems } from "./settings-visibility";
import { AccountOrganizationsSection } from "@/components/orgs/AccountOrganizationsSection";

const ADMIN_APP_URL = process.env.NEXT_PUBLIC_ADMIN_APP_URL || 'http://localhost:3005';

interface SettingsSection {
  title: string;
  items: SettingsItem[];
}

export default function SettingsPage() {
  const router = useRouter();
  const mcp = useMCP();
  const { user } = useAuth();
  // ADR 0008: the store's user carries accountType (useAuth's narrower view does not).
  const isAgentAccount = useAuthStore((state) => state.user?.accountType === 'agent');
  const { showBilling, channel: billingChannel } = useBillingVisibility();
  const isDesktop = mcp.isDesktop;
  const isAdmin = user?.role === 'admin';

  const { isNative } = useCapacitor();

  const filterItems = (items: SettingsItem[]) =>
    filterSettingsItems(items, { isDesktop, showBilling, isNative, billingChannel });

  const settingsSections: SettingsSection[] = [
    {
      title: "Personal",
      items: filterItems([
        {
          title: "Account",
          description: "Manage your account and profile",
          icon: User,
          href: "/settings/account",
          available: true,
        },
        {
          title: "Notifications",
          description: "Manage email notification preferences",
          icon: Bell,
          href: "/settings/notifications",
          available: true,
        },
        {
          title: "Display & Pages",
          description: "Manage interface visibility and global page defaults",
          icon: Eye,
          href: "/settings/display",
          available: true,
        },
        {
          title: "Keyboard Shortcuts",
          description: "Customize keyboard shortcuts",
          icon: Keyboard,
          href: "/settings/hotkeys",
          available: true,
        },
        {
          title: "Backups",
          description: "Create and manage snapshots of your drives",
          icon: HardDrive,
          href: "/settings/backups",
          available: true,
        },
        {
          title: "Usage",
          description: "Credits, usage breakdown, automations & storage",
          icon: Coins,
          href: "/settings/usage",
          available: true,
        },
        {
          title: "Billing",
          description: "Subscription, payment methods & invoices",
          icon: CreditCard,
          href: "/settings/billing",
          available: true,
          mobileHidden: true,
        },
        {
          // The iOS app has no Billing entry (Stripe); its plan sells through In-App Purchase.
          title: "Plan",
          description: "Your subscription",
          icon: CreditCard,
          href: "/settings/plan",
          available: true,
          appleChannelOnly: true,
        },
      ]),
    },
    {
      title: "AI Settings",
      items: filterItems([
        {
          title: "Personalization",
          description: "Customize how AI interacts with you",
          icon: Sparkles,
          href: "/settings/personalization",
          available: true,
        },
        {
          title: "Commands",
          description: "Register pages as slash commands for AI",
          icon: SlashSquare,
          href: "/settings/commands",
          available: true,
        },
        {
          title: "AI Providers",
          description: "Check which AI providers are available on this deployment",
          icon: Key,
          href: "/settings/ai",
          available: true,
        },
        // ADR 0008 Phase 4: AI agents with their own accounts that this person claimed and pays
        // for. Only a person can own an agent, so an agent's own settings never list it.
        ...(isAgentAccount ? [] : [{
          title: "Agents",
          description: "AI agents you have claimed — revoke, rotate secrets, or claim a new one",
          icon: Bot,
          href: "/settings/agents",
          available: true,
        }]),
      ]),
    },
    {
      title: "Integrations",
      items: filterItems([
        {
          title: "Google Calendar",
          description: "Sync events with Google Calendar",
          icon: Calendar,
          href: "/settings/integrations/google-calendar",
          available: true,
        },
        {
          title: "Service Connections",
          description: "Connect external APIs and services to your AI assistants",
          icon: Cable,
          href: "/settings/integrations",
          available: true,
        },
        {
          title: "Agent Accounts",
          description: "API keys, Google and SSH accounts, and website logins your global assistant can use without ever seeing them",
          icon: KeyRound,
          href: "/settings/agent-accounts",
          available: true,
        },
        {
          title: "MCP Connection",
          description: "Connect external tools to PageSpace (Cloud)",
          icon: Plug2,
          href: "/settings/mcp",
          available: true,
        },
        {
          title: "Local MCP Servers",
          description: "Run your own MCP servers (Desktop only)",
          icon: Plug2,
          href: "/settings/local-mcp",
          available: true,
          desktopOnly: true,
        },
        {
          title: "Local environments",
          description: "Your own computers as environments: what they run now, and what runs without asking",
          icon: Laptop,
          href: "/settings/local-envs",
          available: true,
        },
      ]),
    },
    {
      title: "Legal",
      items: filterItems([
        {
          title: "Privacy Policy",
          description: "How PageSpace collects and uses your data",
          icon: Lock,
          href: "/privacy",
          available: true,
          marketing: true,
        },
        {
          title: "Terms of Service",
          description: "The terms that govern your use of PageSpace",
          icon: FileText,
          href: "/terms",
          available: true,
          marketing: true,
        },
        {
          title: "Privacy & Cookies",
          description: "Review or withdraw cookie consent",
          icon: Cookie,
          href: "/settings/privacy",
          available: true,
          // Same reason the cookie banner is hidden there: App Review reads a cookie prompt as tracking.
          nativeHidden: true,
        },
        {
          title: "Open-source licenses",
          description: "Third-party OSS attribution notices",
          icon: Scale,
          href: "/settings/legal/oss-licenses",
          available: true,
        },
      ]),
    },
    ...(isAdmin ? [{
      title: "Administration",
      items: [{
        title: "Admin Console",
        description: "System administration, monitoring, and debugging tools",
        icon: Shield,
        href: ADMIN_APP_URL,
        available: true,
      }],
    }] : []),
  ].filter(section => section.items.length > 0);

  return (
    <div className="container mx-auto px-4 py-10 sm:px-6 lg:px-10 max-w-2xl">
      <div className="mb-8">
        <Button
          variant="ghost"
          size="sm"
          onClick={() => router.push('/dashboard')}
          className="mb-4"
        >
          <ArrowLeft className="h-4 w-4 mr-2" />
          Back to Dashboard
        </Button>
        <h1 className="text-3xl font-bold mb-2">Settings</h1>
        <p className="text-muted-foreground">
          Manage your application settings and preferences
        </p>
      </div>

      <div className="space-y-8">
        {settingsSections.map((section, sectionIndex) => (
          <div key={section.title} className="space-y-8">
            <div>
            <h2 className="text-sm font-medium text-muted-foreground mb-2 px-1">
              {section.title}
            </h2>
            <div className="rounded-lg border bg-card overflow-hidden">
              {section.items.map((item, index) =>
                item.available ? (
                  item.marketing ? (
                    <MarketingLink key={item.href} href={item.href}>
                      <SettingsRow item={item} index={index} />
                    </MarketingLink>
                  ) : item.href.startsWith('http') ? (
                    <a key={item.href} href={item.href} target="_blank" rel="noopener noreferrer">
                      <SettingsRow item={item} index={index} />
                    </a>
                  ) : (
                    <Link key={item.href} href={item.href}>
                      <SettingsRow item={item} index={index} />
                    </Link>
                  )
                ) : (
                  <div
                    key={item.href}
                    className="cursor-not-allowed"
                    aria-disabled="true"
                  >
                    <SettingsRow item={item} index={index} />
                  </div>
                )
              )}
            </div>
            </div>
            {sectionIndex === 0 ? <AccountOrganizationsSection /> : null}
          </div>
        ))}
      </div>
    </div>
  );
}
