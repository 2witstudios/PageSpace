"use client";

import { useEffect, useState } from "react";
import { fetchWithAuth } from "@/lib/auth/auth-fetch";

interface TrashCheck {
  pages: boolean;
  below: boolean;
}

const sentence = ({ pages, below }: TrashCheck, several: boolean): string => {
  if (several) return "Some of these pages, or pages inside them, are published.";
  if (pages && below) return "This page and pages inside it are published.";
  return pages ? "This page is published." : "Pages inside this page are published.";
};

/**
 * The confirm dialog's line about the public site, shown when moving these pages to the trash takes something off it.
 * If the check fails nothing is shown here; the notice after the move still says what was taken off.
 */
export function TrashSiteNote({ pageIds }: { pageIds: readonly string[] }) {
  const [check, setCheck] = useState<TrashCheck | null>(null);
  const key = pageIds.join(",");

  useEffect(() => {
    let current = true;
    setCheck(null);
    void (async () => {
      try {
        const response = await fetchWithAuth("/api/pages/trash-check", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ pageIds: key.split(",") }),
        });
        if (!response.ok) return;
        const { pages, below } = (await response.json()) as Partial<TrashCheck>;
        if (current) setCheck({ pages: pages === true, below: below === true });
      } catch {
        // Said after the move instead.
      }
    })();
    return () => {
      current = false;
    };
  }, [key]);

  if (check === null || (!check.pages && !check.below)) return null;
  return (
    <p role="status" className="text-sm font-medium text-foreground">
      {sentence(check, pageIds.length > 1)} Published pages moved to the trash come off the public site, and restoring does not publish them again.
    </p>
  );
}
