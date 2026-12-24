import Link from "next/link";
import {
  ArrowRight,
  BookOpen,
  CheckSquare,
  Calendar,
  CheckCircle2,
  Circle,
  Sparkles,
  Shield,
  ListTodo,
  Brain,
  Users,
  ChevronDown,
  Heart,
  Leaf,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { APP_URL } from "@/lib/metadata";
import { ImagoChat, ImagoWindow } from "../imago/ImagoWindow";

// ─── Hero ────────────────────────────────────────────────────────────────────

export function HomeschoolHeroSection() {
  return (
    <section className="relative overflow-hidden">
      <div className="absolute inset-0 -z-10 bg-[radial-gradient(ellipse_80%_80%_at_50%_-20%,rgba(59,130,246,0.15),rgba(255,255,255,0))]" />

      <div className="container mx-auto px-4 md:px-6 py-16 md:py-24 lg:py-32">
        <div className="mx-auto max-w-4xl text-center">
          <div className="inline-flex items-center gap-2 rounded-full border border-primary/20 bg-primary/5 px-4 py-1.5 text-sm text-primary mb-6">
            <Heart className="h-4 w-4" />
            <span>For families who teach at home</span>
          </div>

          <h1 className="mb-6 text-4xl font-bold tracking-tight sm:text-5xl md:text-6xl lg:text-7xl">
            One calm workspace{" "}
            <span className="bg-gradient-to-r from-primary to-primary/60 dark:from-[oklch(0.78_0.18_235)] dark:to-[oklch(0.55_0.16_235)] bg-clip-text text-transparent">
              for your whole homeschool
            </span>
          </h1>

          <p className="mx-auto mb-8 max-w-2xl text-lg text-muted-foreground md:text-xl">
            Plan your weeks, see what each child covered, and ask AI for help finding resources —
            without juggling six apps or feeling behind on your planner.
          </p>

          <div className="flex flex-col sm:flex-row items-center justify-center gap-4 mb-12">
            <Button size="lg" asChild className="w-full sm:w-auto">
              <a href={`${APP_URL}/auth/signup`}>
                Start free — no card required
                <ArrowRight className="ml-2 h-4 w-4" />
              </a>
            </Button>
            <Button size="lg" variant="outline" asChild className="w-full sm:w-auto">
              <Link href="/pricing">See pricing</Link>
            </Button>
          </div>

          <p className="text-sm text-muted-foreground">
            Free to start. Unlimited pages, AI chat, and task lists. No credit card needed.
          </p>
        </div>

        <HomeschoolAppPreview />
      </div>
    </section>
  );
}

function HomeschoolAppPreview() {
  return (
    <div className="mx-auto mt-16 flow-root max-w-6xl rounded-2xl shadow-2xl md:mt-24">
      <ImagoWindow
        className="imw-zoomed"
        label="A week’s lesson plan open in PageSpace, with the family’s pages on the left and a chat with Imago on the right, which has added books and copywork to the plan."
        drive="Homeschool"
        edited="Edited just now"
        user="MJ"
        tasksCount={2}
        tabs={[
          { type: "doc", title: "Week 14: American Revolution", active: true },
          { type: "tasks", title: "Emma’s Tasks" },
        ]}
        tree={[
          { type: "folder", title: "Morning Basket", open: true },
          { type: "doc", title: "Week 14: American Revolution", depth: 1, active: true },
          { type: "doc", title: "Nature Journal: Emma", depth: 1 },
          { type: "tasks", title: "Emma’s Tasks" },
          { type: "tasks", title: "Liam’s Tasks" },
          { type: "doc", title: "Living Books List" },
        ]}
        path={["Morning Basket", "Week 14: American Revolution"]}
        turns={[
          {
            said: "Emma loves the Boston Tea Party. Can you suggest some living books and a copywork passage?",
            calls: [
              { tool: "read", target: "Living Books List" },
              { tool: "replace", target: "Week 14" },
            ],
            reply: (
              <>
                Done. I added <em>The Witch of Blackbird Pond</em> and <em>Ben and Me</em> to Books, and put a
                copywork sentence in Tuesday&rsquo;s plan.
              </>
            ),
          },
        ]}
        placeholder="Ask about Week 14: American…"
      >
        <div className="imw-doc-title">Week 14: The American Revolution</div>
        <p>Emma has been asking great questions, and the Boston Tea Party really grabbed her. We&rsquo;ll follow her interest and spend extra time there.</p>
        <div className="imw-doc-heading">Five-day plan</div>
        <ul>
          <li><strong>Monday:</strong> Read aloud <em>Johnny Tremain</em>, ch. 4, then narration.</li>
          <li><strong>Tuesday:</strong> Boston Tea Party deep dive, with copywork from &ldquo;Paul Revere&rsquo;s Ride&rdquo;.</li>
          <li><strong>Wednesday:</strong> Paul Revere&rsquo;s ride, with map work.</li>
          <li><strong>Thursday:</strong> Declaration of Independence. Read key passages together.</li>
          <li><strong>Friday:</strong> Nature walk and week review.</li>
        </ul>
        <div className="imw-doc-heading">Books</div>
        <p><em>Johnny Tremain</em>, <em>The Witch of Blackbird Pond</em>, and <em>Ben and Me</em>.</p>
      </ImagoWindow>
    </div>
  );
}

// ─── Use Cases Strip ─────────────────────────────────────────────────────────

export function HomeschoolUseCasesSection() {
  const useCases = [
    { icon: BookOpen, label: "Morning Planning", desc: "Prep your school day in minutes. AI drafts the plan, you make it yours." },
    { icon: ListTodo, label: "See What You Covered", desc: "Task lists per child show what got done — not just what didn't." },
    { icon: Brain, label: "Research Partner", desc: "Ask for living books, narration prompts, or unit study outlines." },
    { icon: Calendar, label: "Flexible Scheduling", desc: "Plans that absorb sick days, rabbit trails, and field trips." },
    { icon: Users, label: "Co-op Sharing", desc: "Shared drives for co-op families, classes, and group resources." },
  ];

  return (
    <section className="border-t border-border bg-muted/30 py-16 md:py-24">
      <div className="container mx-auto px-4 md:px-6">
        <div className="grid grid-cols-2 md:grid-cols-5 gap-8">
          {useCases.map((uc) => (
            <div key={uc.label} className="text-center">
              <div className="inline-flex h-12 w-12 items-center justify-center rounded-xl bg-primary/10 mb-4">
                <uc.icon className="h-6 w-6 text-primary" />
              </div>
              <h3 className="font-semibold mb-1 text-sm">{uc.label}</h3>
              <p className="text-sm text-muted-foreground">{uc.desc}</p>
            </div>
          ))}
        </div>
      </div>
    </section>
  );
}

// ─── Progress Section ─────────────────────────────────────────────────────────

export function HomeschoolProgressSection() {
  return (
    <section className="border-t border-border bg-muted/30 py-16 md:py-24 lg:py-32">
      <div className="container mx-auto px-4 md:px-6">
        <div className="mx-auto max-w-3xl text-center mb-12 md:mb-16">
          <h2 className="text-3xl font-bold tracking-tight sm:text-4xl md:text-5xl mb-4">
            See what you covered — not just what&apos;s left
          </h2>
          <p className="text-lg text-muted-foreground">
            PageSpace shows your wins, not your gaps. Each child has their own task page.
            Check things off as you go — and at the end of the week, you can actually see what you did.
          </p>
        </div>

        <div className="grid lg:grid-cols-2 gap-12 items-center">
          <ProgressMock />

          <div className="space-y-6">
            {[
              {
                icon: CheckSquare,
                title: "Per-child task pages",
                desc: "Each child gets their own task list. Assignments show subject and completion status — no whiteboard or spreadsheet required.",
              },
              {
                icon: Sparkles,
                title: "Review what you actually taught",
                desc: "At the end of the week, ask AI to summarize what you covered. Useful for portfolios, transcripts, or just seeing your own progress.",
              },
              {
                icon: Leaf,
                title: "Plans that absorb real life",
                desc: "Rabbit trail Tuesday? Sick day Wednesday? PageSpace doesn't judge. Loop through what didn't happen and keep moving forward.",
              },
              {
                icon: Calendar,
                title: "Flexible, not rigid",
                desc: "Works for loop scheduling, Charlotte Mason rhythms, classical four-day weeks — or whatever your family calls normal.",
              },
            ].map((card) => (
              <div key={card.title} className="rounded-xl border border-border bg-card p-6">
                <div className="flex items-start gap-4">
                  <div className="flex h-10 w-10 items-center justify-center rounded-lg bg-primary/10 flex-shrink-0">
                    <card.icon className="h-5 w-5 text-primary" />
                  </div>
                  <div>
                    <h3 className="font-semibold mb-1">{card.title}</h3>
                    <p className="text-sm text-muted-foreground">{card.desc}</p>
                  </div>
                </div>
              </div>
            ))}
          </div>
        </div>
      </div>
    </section>
  );
}

interface StudentTaskProps {
  subject: string;
  task: string;
  done: boolean;
  subjectColor: string;
  dueLabel?: string;
}

function StudentTask({ subject, task, done, subjectColor, dueLabel }: StudentTaskProps) {
  return (
    <div className={`flex items-center gap-3 px-4 py-3 border-b border-border/50 last:border-b-0 transition-colors ${done ? "opacity-50" : ""}`}>
      <div className="shrink-0">
        {done
          ? <CheckCircle2 className="h-4 w-4 text-primary" />
          : <Circle className="h-4 w-4 text-muted-foreground/40" />}
      </div>
      <div className="flex-1 min-w-0">
        <p className={`text-sm leading-snug ${done ? "line-through text-muted-foreground" : "text-foreground"}`}>{task}</p>
        <div className="flex items-center gap-2 mt-0.5">
          <span className={`text-[10px] font-medium px-1.5 py-0.5 rounded ${subjectColor}`}>{subject}</span>
          {dueLabel && <span className="text-[10px] text-muted-foreground">{dueLabel}</span>}
        </div>
      </div>
    </div>
  );
}

function ProgressMock() {
  return (
    <div className="space-y-4">
      <div className="rounded-xl border border-border bg-card shadow-lg overflow-hidden">
        <div className="flex items-center justify-between border-b border-border bg-muted/30 px-4 py-3">
          <div className="flex items-center gap-2">
            <div className="h-6 w-6 rounded-full bg-violet-500 flex items-center justify-center text-[10px] font-bold text-white">E</div>
            <span className="text-sm font-medium">Emma — Week 14</span>
          </div>
          <div className="flex items-center gap-2 text-xs text-muted-foreground">
            <span>3/5 done</span>
            <div className="w-16 h-1.5 rounded-full bg-muted overflow-hidden">
              <div className="w-[60%] h-full bg-primary rounded-full" />
            </div>
          </div>
        </div>
        <StudentTask subject="History" task="Read-aloud: Johnny Tremain, ch. 4" done subjectColor="bg-amber-100 text-amber-700 dark:bg-amber-900/30 dark:text-amber-400" />
        <StudentTask subject="Writing" task="Copywork: Patrick Henry quote" done subjectColor="bg-rose-100 text-rose-700 dark:bg-rose-900/30 dark:text-rose-400" />
        <StudentTask subject="History" task="Narration: Boston Tea Party" done={false} subjectColor="bg-amber-100 text-amber-700 dark:bg-amber-900/30 dark:text-amber-400" dueLabel="Today" />
        <StudentTask subject="Reading" task="Island of the Blue Dolphins, ch. 7" done={false} subjectColor="bg-purple-100 text-purple-700 dark:bg-purple-900/30 dark:text-purple-400" dueLabel="This week" />
        <StudentTask subject="Nature" task="Nature journal — leaf collection" done={false} subjectColor="bg-green-100 text-green-700 dark:bg-green-900/30 dark:text-green-400" dueLabel="Friday" />
      </div>

      <div className="rounded-xl border border-border bg-card shadow-lg overflow-hidden">
        <div className="flex items-center justify-between border-b border-border bg-muted/30 px-4 py-3">
          <div className="flex items-center gap-2">
            <div className="h-6 w-6 rounded-full bg-sky-500 flex items-center justify-center text-[10px] font-bold text-white">L</div>
            <span className="text-sm font-medium">Liam — Week 14</span>
          </div>
          <div className="flex items-center gap-2 text-xs text-muted-foreground">
            <span>4/4 done</span>
            <div className="w-16 h-1.5 rounded-full bg-muted overflow-hidden">
              <div className="w-full h-full bg-green-500 rounded-full" />
            </div>
          </div>
        </div>
        <StudentTask subject="Math" task="Multiplication tables — 7s and 8s" done subjectColor="bg-blue-100 text-blue-700 dark:bg-blue-900/30 dark:text-blue-400" />
        <StudentTask subject="History" task="Draw: Boston Harbor scene" done subjectColor="bg-amber-100 text-amber-700 dark:bg-amber-900/30 dark:text-amber-400" />
        <StudentTask subject="Reading" task="Charlotte&apos;s Web, ch. 4–5" done subjectColor="bg-purple-100 text-purple-700 dark:bg-purple-900/30 dark:text-purple-400" />
        <StudentTask subject="Writing" task="Journal: describe your room" done subjectColor="bg-rose-100 text-rose-700 dark:bg-rose-900/30 dark:text-rose-400" />
      </div>
    </div>
  );
}

// ─── AI Research Section ──────────────────────────────────────────────────────

export function HomeschoolAITutorSection() {
  return (
    <section className="border-t border-border py-16 md:py-24 lg:py-32 overflow-hidden">
      <div className="container mx-auto px-4 md:px-6">
        <div className="mx-auto max-w-3xl text-center mb-12 md:mb-16">
          <h2 className="text-3xl font-bold tracking-tight sm:text-4xl md:text-5xl mb-4">
            An AI that already knows what you&apos;re studying
          </h2>
          <p className="text-lg text-muted-foreground">
            Because your curriculum lives in PageSpace, AI has context — ask for living book
            recommendations, narration prompts, or a rabbit-trail outline without re-explaining
            your whole approach every time.
          </p>
        </div>

        <div className="grid lg:grid-cols-2 gap-12 items-center">
          <div className="space-y-6 order-1 lg:order-2">
            {[
              {
                icon: Brain,
                title: "Context from your curriculum",
                desc: "PageSpace reads your lesson plans before answering. AI already knows what unit you're in, what resources you use, and what level to pitch its suggestions.",
              },
              {
                icon: Sparkles,
                title: "Follow the rabbit trails",
                desc: "Curious about something? Ask AI to expand on it, find related living books, or add a detour to this week's plan. Delight-directed learning has a planning partner now.",
              },
              {
                icon: BookOpen,
                title: "Narration and copywork help",
                desc: "Generate narration prompts for any reading passage, copywork sentences at the right level, or comprehension questions you can ask over lunch.",
              },
              {
                icon: Shield,
                title: "You stay the teacher",
                desc: "AI is a research and planning tool. You make the decisions about what your family studies and how. It just makes preparation a lot faster.",
              },
            ].map((card) => (
              <div key={card.title} className="rounded-xl border border-border bg-card p-6">
                <div className="flex items-start gap-4">
                  <div className="flex h-10 w-10 items-center justify-center rounded-lg bg-primary/10 flex-shrink-0">
                    <card.icon className="h-5 w-5 text-primary" />
                  </div>
                  <div>
                    <h3 className="font-semibold mb-1">{card.title}</h3>
                    <p className="text-sm text-muted-foreground">{card.desc}</p>
                  </div>
                </div>
              </div>
            ))}
          </div>

          <div className="order-2 lg:order-1">
            <AITutorMock />
          </div>
        </div>
      </div>
    </section>
  );
}

function AITutorMock() {
  return (
    <ImagoChat
      label="A chat with Imago, which reads the week’s plan, suggests two living books and a copywork passage, and adds them to the plan."
      turns={[
        {
          said: "Emma got really into the Boston Tea Party. Can you suggest some living books and a copywork passage?",
          calls: [
            { tool: "read", target: "Morning Basket" },
            { tool: "read", target: "Week 14" },
          ],
          reply: (
            <>
              <em>The Witch of Blackbird Pond</em> by Elizabeth Speare is set in the colonies and suits Emma&rsquo;s
              level. <em>Ben and Me</em> by Robert Lawson is a lighter companion. For copywork, try the opening of
              Longfellow&rsquo;s &ldquo;Paul Revere&rsquo;s Ride&rdquo;.
            </>
          ),
        },
        {
          said: "Perfect. Add those to this week’s plan.",
          calls: [{ tool: "replace", target: "Week 14" }],
          reply: "Done. The books are under Books, and the copywork is in Tuesday’s plan.",
        },
      ]}
      placeholder="Ask anything…"
    />
  );
}

// ─── FAQ Section ──────────────────────────────────────────────────────────────

const faqs = [
  {
    q: "Is this going to be another tool I start beautifully in September and abandon by October?",
    a: "That's the realest question we hear. Most planners fail because they're built around what you haven't done yet. PageSpace shows what you did — check off what you covered, and the record builds itself as you go. There's no elaborate setup to maintain, no blank pages making you feel behind. You just use it each day and look back at the end of the week.",
  },
  {
    q: "Do I need to be tech-savvy to use this?",
    a: "No. If you can use a notes app or Google Docs, you can use PageSpace. You create pages, type in them, and ask AI questions in a chat. The learning curve is a few minutes, not a few days.",
  },
  {
    q: "How much does it cost?",
    a: "PageSpace has a free tier that includes unlimited pages, AI chat, and task lists — everything you need to get started. Paid plans start at $15/month if you want more credits or storage. No credit card required to sign up.",
  },
  {
    q: "Is my family's information private?",
    a: "Yes. Your workspace content is private to your account. We don't sell your data or use your family's content to train AI models. All sessions are encrypted in transit and at rest.",
  },
  {
    q: "Does it work for Charlotte Mason, Classical, eclectic — or the approach we made up ourselves?",
    a: "PageSpace is a workspace, not a curriculum. There's no predetermined structure you have to fit into. You set it up however matches your family — morning basket folders, loop schedules, subject-by-child pages, or something entirely your own. AI suggestions pull from the context you've built, not a generic template.",
  },
  {
    q: "Can I use it with a co-op group?",
    a: "Yes. You can create a shared drive and invite other families. Each family manages their own pages while sharing lesson plans, schedules, and resources with the group. Works well for co-op classes, book clubs, and shared unit studies.",
  },
];

export function HomeschoolFAQSection() {
  return (
    <section className="border-t border-border bg-muted/30 py-16 md:py-24 lg:py-32">
      <div className="container mx-auto px-4 md:px-6">
        <div className="mx-auto max-w-3xl text-center mb-12">
          <h2 className="text-3xl font-bold tracking-tight sm:text-4xl mb-4">
            Questions we actually hear
          </h2>
          <p className="text-lg text-muted-foreground">
            Honest answers to the things homeschool families ask us.
          </p>
        </div>

        <div className="mx-auto max-w-3xl divide-y divide-border rounded-xl border border-border bg-card shadow-sm overflow-hidden">
          {faqs.map((faq) => (
            <details key={faq.q} className="group px-6 py-5">
              <summary className="flex cursor-pointer items-center justify-between gap-4 list-none font-semibold text-base">
                {faq.q}
                <ChevronDown className="h-4 w-4 shrink-0 text-muted-foreground transition-transform duration-200 group-open:rotate-180" />
              </summary>
              <p className="mt-3 text-sm text-muted-foreground leading-relaxed">
                {faq.a}
              </p>
            </details>
          ))}
        </div>
      </div>
    </section>
  );
}

// ─── CTA Section ──────────────────────────────────────────────────────────────

export function HomeschoolCTASection() {
  return (
    <section className="border-t border-border bg-gradient-to-b from-muted/50 to-background py-16 md:py-24 lg:py-32">
      <div className="container mx-auto px-4 md:px-6">
        <div className="mx-auto max-w-4xl text-center">
          <h2 className="text-3xl font-bold tracking-tight sm:text-4xl md:text-5xl mb-6">
            Start your school year with a clear workspace
          </h2>

          <p className="mx-auto max-w-2xl text-lg text-muted-foreground mb-10">
            Free to start. Takes five minutes. Set up your first folder, ask AI to draft this week&apos;s plan, and see how much lighter planning feels.
          </p>

          <div className="flex flex-col sm:flex-row items-center justify-center gap-4 mb-10">
            <Button size="lg" asChild className="w-full sm:w-auto">
              <a href={`${APP_URL}/auth/signup`}>
                Start free — no card required
                <ArrowRight className="ml-2 h-4 w-4" />
              </a>
            </Button>
            <Button size="lg" variant="outline" asChild className="w-full sm:w-auto">
              <Link href="/pricing">Compare plans</Link>
            </Button>
          </div>

          <div className="flex flex-wrap items-center justify-center gap-6 pt-8 border-t border-border text-sm text-muted-foreground">
            <span className="flex items-center gap-2">
              <CheckCircle2 className="h-4 w-4 text-green-500" />
              Unlimited pages and documents
            </span>
            <span className="flex items-center gap-2">
              <CheckCircle2 className="h-4 w-4 text-green-500" />
              AI chat included on free tier
            </span>
            <span className="flex items-center gap-2">
              <CheckCircle2 className="h-4 w-4 text-green-500" />
              Task lists for every child
            </span>
            <span className="flex items-center gap-2">
              <CheckCircle2 className="h-4 w-4 text-green-500" />
              Works on Mac, Windows, iOS, Android
            </span>
          </div>
        </div>
      </div>
    </section>
  );
}
