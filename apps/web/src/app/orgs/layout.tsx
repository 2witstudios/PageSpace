import type { Metadata } from "next";
import { ClassicGate } from "@/components/imago/ClassicGate";
import OrgsLayoutClient from "./OrgsLayoutClient";

export const metadata: Metadata = {
  robots: { index: false, follow: false },
};

export default function OrgsLayout({ children }: { children: React.ReactNode }) {
  return (
    <ClassicGate>
      <OrgsLayoutClient>{children}</OrgsLayoutClient>
    </ClassicGate>
  );
}
