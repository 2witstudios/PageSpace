"use client";

import { useReducedMotion, motion } from "motion/react";
import {
  AlertTriangle,
  AtSign,
  Bot,
  Calendar,
  CheckSquare,
  FileText,
  MessageSquare,
  Newspaper,
  type LucideIcon,
} from "lucide-react";
import Link from "@/imago/retained-adapters/link";
import type { ComposedLine, SignalIconName } from "@pagespace/lib/home-signals/composer";
import { cn } from "@/imago/retained/lib/utils";
import { OrgContentWithheldNotice } from "@/imago/retained/components/auth/OrgContentWithheldNotice";
import type { OrgContentSignInRequired } from "@/imago/retained/lib/auth/org-sign-in-denial";

// Keyed by SignalIconName (not a bare string) so a new icon NAME introduced
// in composer.ts's SIGNAL_ICON — the actual value domain ComposedLine.icon
// draws from — is a compile error here until a component is added, instead
// of silently rendering no icon at runtime.
const ICONS: Record<SignalIconName, LucideIcon> = {
  at: AtSign,
  "alert-triangle": AlertTriangle,
  calendar: Calendar,
  bot: Bot,
  "check-square": CheckSquare,
  "message-square": MessageSquare,
  "file-text": FileText,
  // The wire key stays 'sparkles' (composer.ts's pulse summary); imago draws it as a newspaper.
  sparkles: Newspaper,
};

export interface HomeLineProps {
  line: ComposedLine;
  /** An org's sign-in policy withholds the Pulse summary from this sign-in (D-OW-62): say so, and offer the prompt. */
  signInRequired?: OrgContentSignInRequired | null;
  className?: string;
}

/**
 * The Home "signal line": a small greeting plus one line of text above the
 * composer. Deliberately minimal — one lead fact in normal weight, the rest
 * muted after middots, an icon naming the lead fact's kind (or none at all
 * on a quiet day). This replaces the generic WelcomeContent title/subtitle
 * in global-assistant mode only.
 */
export function HomeLine({ line, signInRequired = null, className }: HomeLineProps) {
  const shouldReduceMotion = useReducedMotion();
  const Icon = line.icon ? ICONS[line.icon] : null;

  // ChatLayout's welcome overlay is `pointer-events-none` (it sits above the
  // conversation while centered); HomeSuggestions' buttons already opt back
  // in per-element, and this link needs the same treatment or it renders
  // clickable-looking but never receives the click.
  const leadNode = line.leadHref && line.lead ? (
    <Link
      href={line.leadHref}
      className="pointer-events-auto text-foreground hover:underline underline-offset-2"
    >
      {line.lead}
    </Link>
  ) : (
    <span className="text-foreground">{line.lead}</span>
  );

  return (
    <motion.div
      className={cn("flex flex-col items-center text-center gap-4 mb-6", className)}
      initial={shouldReduceMotion ? { opacity: 1 } : { opacity: 0, y: 8 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: shouldReduceMotion ? 0 : 0.3 }}
    >
      <h2 className="text-xl font-medium text-foreground tracking-tight">{line.greeting}</h2>
      <p className="flex items-center gap-2 text-sm leading-relaxed text-muted-foreground px-2">
        {Icon && <Icon className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden />}
        <span>
          {line.lead && leadNode}
          {line.rest.map((fact) => (
            <span key={fact}> · {fact}</span>
          ))}
        </span>
      </p>
      {signInRequired ? (
        <OrgContentWithheldNotice subject="Your Pulse summary" signInRequired={signInRequired} className="max-w-md" />
      ) : null}
    </motion.div>
  );
}
