"use client";

import { Button } from "@/components/ui/button";
import { useLoggedIn } from "@/hooks/use-logged-in";
import { APP_URL } from "@/lib/metadata";

export function NavbarAuthButtons() {
  if (useLoggedIn()) {
    return (
      <Button size="sm" asChild>
        <a href={`${APP_URL}/dashboard`}>Open app</a>
      </Button>
    );
  }

  return (
    <>
      <Button variant="ghost" size="sm" asChild className="hidden sm:inline-flex">
        <a href={`${APP_URL}/auth/signin`}>Log in</a>
      </Button>
      <Button size="sm" asChild>
        <a href={`${APP_URL}/auth/signup`}>Get Started</a>
      </Button>
    </>
  );
}
