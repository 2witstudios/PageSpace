"use client";

import Link from "next/link";
import { Menu, Search } from "lucide-react";
import { Popover } from "radix-ui";
import { Button } from "@/components/ui/button";
import { openSearch } from "@/components/SearchDialog";
import { ThemeToggle } from "@/components/ThemeToggle";
import { useLoggedIn } from "@/hooks/use-logged-in";
import { APP_URL } from "@/lib/metadata";

const ROW = "flex w-full items-center gap-2 rounded-md px-3 py-2.5 text-left text-base text-foreground hover:bg-accent outline-none focus-visible:ring-2 focus-visible:ring-ring";

/** The site's links where the bar has no room for them, plus whatever else the bar drops on a phone. */
export function NavbarMenu({ links }: { links: { href: string; label: string }[] }) {
  const loggedIn = useLoggedIn();
  return (
    <Popover.Root>
      <Popover.Trigger asChild>
        <Button variant="ghost" size="icon" aria-label="Menu" className="lg:hidden">
          <Menu className="size-5" />
        </Button>
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content
          align="end"
          sideOffset={10}
          collisionPadding={12}
          aria-label="Menu"
          className="z-50 max-h-(--radix-popover-content-available-height) w-64 overflow-y-auto rounded-xl border border-border bg-popover p-2 text-popover-foreground shadow-lg outline-none lg:hidden"
        >
          <nav aria-label="Main">
            {links.map(({ href, label }) => (
              <Popover.Close asChild key={href}>
                <Link href={href} className={ROW}>{label}</Link>
              </Popover.Close>
            ))}
          </nav>
          <div className="mt-2 border-t border-border pt-2 sm:hidden">
            <Popover.Close asChild>
              <button type="button" onClick={openSearch} className={`${ROW} min-[380px]:hidden`}>
                <Search className="size-4" />
                Search
              </button>
            </Popover.Close>
            {loggedIn ? null : <a href={`${APP_URL}/auth/signin`} className={ROW}>Log in</a>}
            <div className="flex items-center justify-between px-3 py-1 text-base">
              Theme
              <ThemeToggle />
            </div>
          </div>
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}
