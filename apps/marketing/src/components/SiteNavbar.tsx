import Link from "next/link";
import Image from "next/image";
import { Search } from "lucide-react";
import { SearchTrigger } from "@/components/SearchTrigger";
import { ThemeToggle } from "@/components/ThemeToggle";
import { NavbarMenu } from "@/components/NavbarMenu";
import { NavbarAuthButtons } from "@/components/NavbarAuthButtons";

const navLinks = [
  { href: "/pricing", label: "Pricing" },
  { href: "/downloads", label: "Downloads" },
  { href: "/docs", label: "Docs" },
  { href: "/blog", label: "Blog" },
  { href: "/faq", label: "FAQ" },
];

export function SiteNavbar() {
  return (
    <header className="sticky top-0 z-50 pt-[env(safe-area-inset-top)] liquid-glass-thin border-b border-[var(--separator)] text-card-foreground shadow-[var(--shadow-ambient)] dark:shadow-none">
      {/* Everything here keeps its size except the search field, which takes what is
          left and exists only where there is room for it beside the links. */}
      <div className="flex items-center gap-2 px-3 py-2.5 sm:px-4">
        <Link href="/" className="mr-1 flex shrink-0 items-center gap-2 text-sm" aria-label="PageSpace home">
          <Image src="/android-chrome-192x192.png" alt="" width={20} height={20} className="rounded" />
          <span className="font-semibold text-gray-900 dark:text-gray-100">PageSpace</span>
        </Link>

        <div className="flex min-w-0 flex-1 items-center">
          <SearchTrigger className="hidden w-full min-w-0 max-w-sm items-center rounded-md border border-input bg-transparent px-3 py-1.5 text-sm text-muted-foreground shadow-xs hover:bg-accent transition-colors cursor-pointer lg:flex">
            <Search className="mr-2 h-4 w-4 shrink-0" />
            <span className="min-w-0 flex-1 truncate text-left">Search...</span>
            <kbd className="ml-2 inline-flex h-5 shrink-0 items-center gap-0.5 rounded border border-border bg-muted px-1.5 text-[10px] font-medium text-muted-foreground">
              <span>⌘</span>K
            </kbd>
          </SearchTrigger>
          <SearchTrigger
            className="hidden h-9 w-9 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground transition-colors min-[380px]:inline-flex lg:hidden"
            aria-label="Open search"
          >
            <Search className="h-5 w-5" />
          </SearchTrigger>
        </div>

        <nav aria-label="Main" className="hidden shrink-0 items-center gap-1 lg:flex">
          {navLinks.map(({ href, label }) => (
            <Link
              key={href}
              href={href}
              className="px-3 py-1.5 text-sm text-muted-foreground hover:text-foreground transition-colors rounded-md hover:bg-accent"
            >
              {label}
            </Link>
          ))}
        </nav>

        <div className="flex shrink-0 items-center gap-1 sm:gap-2">
          <span className="hidden sm:contents"><ThemeToggle /></span>
          <NavbarAuthButtons />
          <NavbarMenu links={navLinks} />
        </div>
      </div>
    </header>
  );
}
