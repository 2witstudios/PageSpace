import type { Metadata } from "next";
import { ClassicGate } from "@/components/imago/ClassicGate";
import SettingsLayoutClient from "./SettingsLayoutClient";

export const metadata: Metadata = {
  robots: { index: false, follow: false },
};

export default function SettingsLayout({ children }: { children: React.ReactNode }) {
  return (
    <ClassicGate>
      <SettingsLayoutClient>{children}</SettingsLayoutClient>
    </ClassicGate>
  );
}
