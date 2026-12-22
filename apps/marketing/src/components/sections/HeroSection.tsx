import Link from "next/link";
import { ArrowRight } from "lucide-react";
import { APP_URL } from "@/lib/metadata";
import { AppStoreBadge } from "../AppStoreBadge";
import { ImagoWindow, type ImagoFace, type ImagoTab, type ImagoTurn } from "../imago/ImagoWindow";
import { ScaledAppWindow } from "./landing/ScaledAppWindow";
import { HeroPhone } from "./landing/HeroPhone";
import { HeroDemo } from "./landing/HeroDemo";
import { HeroBackdrop } from "./landing/HeroBackdrop";

const TABS: ImagoTab[] = [
  { type: "doc", title: "Spec" },
  { type: "doc", title: "Launch Plan", active: true },
  { type: "channel", title: "product-launch" },
];

const FACES: ImagoFace[] = [
  { initials: "SK", color: "oklch(0.86 0.07 150)" },
  { initials: "MR", color: "oklch(0.87 0.07 60)" },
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
      { tool: "Read Page", target: "Spec" },
      { tool: "Edit Document", target: "Launch Plan" },
      { tool: "Create Task", target: "Launch Tasks" },
      { tool: "Edit Sheet", target: "Budget" },
    ],
    reply: "Done. The plan is on this page, the team’s tasks are in Launch Tasks, and the budget balances.",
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
                label="PageSpace: a Launch Plan document open beside a chat with Imago, which has read the spec, written the plan, created the tasks and updated the budget."
                drive="A"
                user="JD"
                unread={3}
                tasksCount={6}
                tabs={TABS}
                path={["Product Launch", "Launch Plan"]}
                faces={FACES}
                turns={TURNS}
                placeholder="Ask about this page…"
                live
              >
                <div className="imw-doc-title" data-demo-part="doc">Launch Plan</div>
                <p data-demo-part="doc">
                  Everything for Tuesday&rsquo;s launch: owners, timeline, and the checklist the team runs from. Imago
                  drafted this from the Spec.
                </p>
                <div className="imw-doc-heading" data-demo-part="doc">Launch week</div>
                <ul data-demo-part="doc">
                  <li>Finalize positioning and the announcement copy</li>
                  <li>Ship the redesigned onboarding and measure activation</li>
                  <li>Publish the launch post, send the email, and brief support</li>
                </ul>
                <div className="imw-doc-heading" data-demo-part="doc">Owners</div>
                <p data-demo-part="doc">Sam has the announcement, Maya has onboarding, and Jordan runs support on the day.</p>
              </ImagoWindow>
            </HeroDemo>
          </ScaledAppWindow>
          <div className="hero-app">
            <div>
              <p>The same chat on your iPhone and iPad.</p>
              <AppStoreBadge />
            </div>
          </div>
          <HeroPhone />
        </div>
      </div>
    </section>
  );
}
