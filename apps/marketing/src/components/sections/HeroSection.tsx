import Link from "next/link";
import { ArrowRight } from "lucide-react";
import { APP_URL } from "@/lib/metadata";
import { AppStoreBadge } from "../AppStoreBadge";
import { ImagoWindow, type ImagoTab, type ImagoTurn } from "../imago/ImagoWindow";
import { ScaledAppWindow } from "./landing/ScaledAppWindow";
import { HeroPhone } from "./landing/HeroPhone";
import { HeroDemo } from "./landing/HeroDemo";
import { HeroBackdrop } from "./landing/HeroBackdrop";

const TABS: ImagoTab[] = [
  { type: "doc", title: "Launch Plan", active: true },
  { type: "tasks", title: "Launch Tasks" },
];

/* The earlier turn is what makes this one continuous chat rather than a prompt
   box: it was said on another page, and it is still here. */
const TURNS: ImagoTurn[] = [
  {
    said: "Is the spec final?",
    reply: "Yes. Sam signed it off this morning, and the launch is set for Tuesday.",
  },
  {
    said: "Prep next week’s launch from the spec.",
    calls: [
      { tool: "read", target: "Spec" },
      { tool: "replace", target: "Launch Plan" },
      { tool: "createTask", target: "Brief support" },
    ],
    reply: "Done. The plan is on this page and the team’s tasks are in Launch Tasks.",
  },
];

/**
 * Hero — product-as-hero, split layout. Left: the single page <h1>, a quiet
 * answer block (AEO DAB, first 200 words), and one "Start free" CTA. Right: the
 * product, Imago. All titles inside the window are non-semantic (AEO single-H1).
 */
export function HeroSection() {
  return (
    <section className="hero">
      <HeroBackdrop />
      <div className="hero-in">
        <div className="hero-cap">
          <h1 className="hero-h">The workspace that keeps working</h1>
          <p className="hero-sub">
            Your virtual office, where you, your team, and your agents all work together. Imago, the built-in
            assistant, sits beside every page in one chat that follows you.
          </p>
          <div className="hero-cta">
            <a className="cta-primary" href={`${APP_URL}/auth/signup`}>
              Start free
              <span className="cta-arrow" aria-hidden="true">
                <ArrowRight />
              </span>
            </a>
            <Link className="hero-plat" href="/downloads">
              Also for Mac, Windows and Linux
            </Link>
          </div>
          <p className="hero-new">
            Used PageSpace before? <Link href="/blog/the-new-pagespace">See what&rsquo;s new</Link> and{" "}
            <Link href="/docs/where-did-it-go">where everything went</Link>.
          </p>
        </div>

        <div className="hero-window">
          <ScaledAppWindow>
            <HeroDemo>
              <ImagoWindow
                className="appwin"
                label="PageSpace: a Launch Plan document open beside a chat with Imago, which has read the spec, written the plan and created the tasks."
                drive="Acme"
                user="JD"
                unread={3}
                tasksCount={6}
                tabs={TABS}
                path={["Product Launch", "Launch Plan"]}
                turns={TURNS}
                edited="Edited just now"
                placeholder="Ask about Launch Plan…"
                live
              >
                <div className="imw-doc-title" data-demo-part="doc">Launch Plan</div>
                <p data-demo-part="doc">
                  Everything for Tuesday&rsquo;s launch: the timeline, and the checklist the team runs from. Imago
                  drafted this from the Spec.
                </p>
                <div className="imw-doc-heading" data-demo-part="doc">Launch week</div>
                <ul data-demo-part="doc">
                  <li>Finalize the announcement copy</li>
                  <li>Ship the redesigned onboarding</li>
                  <li>Publish the post and brief support</li>
                </ul>
              </ImagoWindow>
              <HeroPhone />
            </HeroDemo>
          </ScaledAppWindow>
          <div className="hero-app">
            <div>
              <p>The same chat on your iPhone and iPad.</p>
              <AppStoreBadge />
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}
