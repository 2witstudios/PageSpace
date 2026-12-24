import type { Metadata } from "next";
import { ClassicGate } from "@/components/imago/ClassicGate";
import DashboardLayoutClient from "./DashboardLayoutClient";

export const metadata: Metadata = {
  robots: { index: false, follow: false },
};

export default function DashboardLayout({ children }: { children: React.ReactNode }) {
  return (
    <ClassicGate>
      <DashboardLayoutClient>{children}</DashboardLayoutClient>
    </ClassicGate>
  );
}
