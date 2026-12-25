import { useEffect, useState } from "react";
import { fetchWithAuth } from "@/lib/auth/auth-fetch";
import type { MovedAgents } from "@/lib/pages/moved-agents-note";

/** What a move changes: whether other people lose access to the pages, and which agents move. */
export interface MoveChanges {
  othersLoseAccess: boolean;
  movedAgents: MovedAgents;
}

/** `none`: no question to ask. `unknown`: the check failed. */
export type MoveCheck = "none" | "checking" | "unknown" | MoveChanges;

/** What changes when these pages (ids joined by commas) move into this drive. No drive, no question. */
export function useMoveCheck(pageIds: string, targetDriveId: string): MoveCheck {
  const question = pageIds && targetDriveId ? `${targetDriveId}:${pageIds}` : "";
  const [answered, setAnswered] = useState<{ question: string; answer: MoveCheck } | null>(null);

  useEffect(() => {
    if (!question) return;
    let current = true;
    const settle = (answer: MoveCheck) => {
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
        const { othersLoseAccess, movedAgents } = (await response.json()) as Partial<MoveChanges>;
        settle({ othersLoseAccess: othersLoseAccess === true, movedAgents: movedAgents ?? { count: 0, canReturn: true, workflows: 0 } });
      } catch {
        settle("unknown");
      }
    })();
    return () => {
      current = false;
    };
  }, [question, pageIds, targetDriveId]);

  if (!question) return "none";
  return answered?.question === question ? answered.answer : "checking";
}
