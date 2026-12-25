import { useEffect, useState } from "react";
import { fetchWithAuth } from "@/lib/auth/auth-fetch";

/** `unknown`: the target is, or may be, a Home drive, and the check failed. */
export type OthersLoseAccess = "no" | "checking" | "lose" | "unknown";

/** Whether other people lose access when these pages (ids joined by commas) move into this drive. No drive, no question. */
export function useOthersLoseAccess(pageIds: string, targetDriveId: string): OthersLoseAccess {
  const question = pageIds && targetDriveId ? `${targetDriveId}:${pageIds}` : "";
  const [answered, setAnswered] = useState<{ question: string; answer: OthersLoseAccess } | null>(null);

  useEffect(() => {
    if (!question) return;
    let current = true;
    const settle = (answer: OthersLoseAccess) => {
      if (current) setAnswered({ question, answer });
    };
    setAnswered(null);
    void (async () => {
      try {
        const response = await fetchWithAuth("/api/pages/move-check", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ pageIds: pageIds.split(","), targetDriveId }),
        });
        if (!response.ok) return settle("unknown");
        const { othersLoseAccess } = (await response.json()) as { othersLoseAccess?: boolean };
        settle(othersLoseAccess ? "lose" : "no");
      } catch {
        settle("unknown");
      }
    })();
    return () => {
      current = false;
    };
  }, [question, pageIds, targetDriveId]);

  if (!question) return "no";
  return answered?.question === question ? answered.answer : "checking";
}
